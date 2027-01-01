// GameShareCapture.exe: captures ONE window with Windows Graphics Capture and
// hands the pictures to GameShare as shared textures (NV12), so the pixels
// never leave the graphics card.
//
//   GameShareCapture.exe <hwnd> <pid> <fps> <height> [<vendorId>:<deviceId>]
//
// <pid> is the GameShare process that gets the texture handles. Pictures are
// scaled down to fit 16:9 at <height>, never up. The last argument picks the
// graphics card (decimal ids); it must be the one GameShare draws with.
//
// stdout, one message per line:
//   T <generation> <width> <height> <handle> x8   a new set of textures
//   F <generation> <index> <time in us>           a picture is ready in one of them
//   C                                             the window was closed
// stdin:
//   R <generation> <index>                        that texture is free again
//   Q <fps> <height>                              change the quality
//
// It exits when stdin closes (so it never outlives GameShare). Errors go to
// stderr as one line starting with "ERROR", with exit code 1. After C or an
// error it waits up to 300 ms for the textures still out, then closes all handles.
//
// Build (Windows, Visual Studio Build Tools): npm run build:capture
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <unknwn.h>
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <d3d11_4.h>
#include <dwmapi.h>
#include <dxgi1_2.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

using winrt::com_ptr;
namespace wgc = winrt::Windows::Graphics::Capture;
namespace wdx = winrt::Windows::Graphics::DirectX;
using winrt::Windows::Graphics::SizeInt32;

static const int kTextures = 8;
static const int kPoolFrames = 4;                    // one of them stays with us, for repeating
static const UINT kSmallest = 16;                    // ignore windows collapsed to less than this
static const long long kRepeatAfter = 450'000;       // us without a new picture: 2 a second, as waits run long
static const long long kRingInterval = 250'000;      // us between two sets of textures
static const size_t kRetiredRings = 2;               // old sets GameShare may still hold when a new one starts
static const long long kClosing = 200'000;           // us a window may take to be gone once Windows says it closed
static const long long kFarewell = 300'000;          // us GameShare gets to hand textures back before we leave
static const long long kEarly = 1000;                // us a picture may come ahead of its turn
static const DWORD kExitDeadline = 700;              // ms to clean up once GameShare is gone

// ---- small helpers

static void check(HRESULT hr, const char *what) {
  if (SUCCEEDED(hr)) return;
  char text[200];
  snprintf(text, sizeof text, "%s (0x%08lx)", what, (unsigned long)hr);
  throw std::runtime_error(text);
}

static void checkWin32(bool ok, const char *what) {
  if (!ok) check(HRESULT_FROM_WIN32(GetLastError()), what);
}

// Microseconds on the clock that also stamps captured frames.
static long long now() {
  LARGE_INTEGER count, perSecond;
  QueryPerformanceCounter(&count);
  QueryPerformanceFrequency(&perSecond);
  return (long long)(count.QuadPart * 1e6 / perSecond.QuadPart);
}

static void say(const std::string &line) {
  std::string text = line + "\n";
  DWORD written;
  checkWin32(WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), text.data(), (DWORD)text.size(), &written, nullptr),
             "GameShare stopped listening");
}

// ---- what other threads tell the capture thread

// Everything about the capture itself happens on the main thread. The others
// (stdin, and Windows announcing frames) only leave a note here and wake it.
struct Inbox {
  HANDLE wake = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  std::atomic<bool> stdinClosed{false};
  std::atomic<bool> windowClosed{false};

  void add(std::string line) {
    {
      std::lock_guard lock(mutex);
      lines.push_back(std::move(line));
    }
    SetEvent(wake);
  }
  std::deque<std::string> take() {
    std::lock_guard lock(mutex);
    return std::exchange(lines, {});
  }

 private:
  std::mutex mutex;
  std::deque<std::string> lines;
};

// Never freed: the other threads may use it until the very end.
static Inbox &inbox = *new Inbox;

static DWORD WINAPI readStdin(LPVOID) {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  std::string rest;
  char buf[256];
  DWORD n;
  while (ReadFile(in, buf, sizeof buf, &n, nullptr) && n > 0) {
    rest.append(buf, n);
    for (size_t end; (end = rest.find('\n')) != std::string::npos; rest.erase(0, end + 1)) {
      inbox.add(rest.substr(0, end));
    }
  }
  inbox.stdinClosed = true;
  SetEvent(inbox.wake);
  // The main thread cleans up and exits; don't let a stuck driver keep us here.
  Sleep(kExitDeadline);
  ExitProcess(0);
}

// ---- pictures

struct Layout {
  SizeInt32 content{};         // the part of the captured texture that has the window
  UINT width = 0, height = 0;  // of the textures we hand out
  bool operator==(const Layout &o) const {
    return content == o.content && width == o.width && height == o.height;
  }
  bool tooSmall() const { return std::min(width, height) < kSmallest; }
};

// Fits 16:9 at maxHeight. NV12 needs even sizes.
static Layout layoutFor(SizeInt32 content, const RECT &crop, int maxHeight) {
  double w = crop.right - crop.left, h = crop.bottom - crop.top;
  double scale = std::min({1.0, maxHeight * 16 / 9.0 / w, maxHeight / h});
  return {content, (UINT)(w * scale + .5) & ~1u, (UINT)(h * scale + .5) & ~1u};
}

struct Picture {
  wgc::Direct3D11CaptureFrame frame{nullptr};  // holding it keeps Windows from reusing the texture
  com_ptr<ID3D11Texture2D> texture;
  RECT crop{};    // the part of the content we show
  Layout layout;  // how it goes out; never too small
  long long time = 0;
};

struct Graphics {
  com_ptr<ID3D11Device> device;
  com_ptr<ID3D11DeviceContext4> context;
  com_ptr<ID3D11VideoDevice> video;
  com_ptr<ID3D11VideoContext1> videoContext;
};

// One set of shared textures, and the converter that fills them. Its handles in
// the GameShare process are closed with it (GameShare can't close them itself).
class Ring {
 public:
  enum class State { Free, Converting, WithApp };
  struct Texture {
    com_ptr<ID3D11VideoProcessorOutputView> output;
    com_ptr<IDXGIKeyedMutex> mutex;
    HANDLE remote = nullptr;  // only means something in the GameShare process
    State state = State::Free;
  };

  const int generation;
  const Layout layout;
  std::array<Texture, kTextures> textures;

  Ring(const Graphics &graphics, HANDLE app, int generation, const Layout &layout)
      : generation(generation), layout(layout), graphics(graphics), app(app) {
    try {
      createConverter();
      for (Texture &texture : textures) createTexture(texture);
    } catch (...) {
      closeHandles();
      throw;
    }
  }
  Ring(const Ring &) = delete;
  Ring &operator=(const Ring &) = delete;
  ~Ring() { closeHandles(); }

  std::string announcement() const {
    std::string line = "T " + std::to_string(generation) + " " + std::to_string(layout.width) + " " +
                       std::to_string(layout.height);
    for (const Texture &texture : textures) line += " " + std::to_string((ULONG_PTR)texture.remote);
    return line;
  }

  bool has(State state) const {
    return std::any_of(textures.begin(), textures.end(), [&](const Texture &t) { return t.state == state; });
  }

  // Queues the conversion on the graphics card. Returns the index of the
  // texture it goes to, or -1 when none is free.
  int convert(const Picture &picture) {
    for (int i = 0; i < kTextures; i++) {
      Texture &texture = textures[i];
      if (texture.state != State::Free) continue;
      HRESULT hr = texture.mutex->AcquireSync(0, 0);
      check(hr, "locking a texture");
      if (hr != S_OK) continue;  // handed back, but the card is still reading it
      hr = blit(picture, texture);
      texture.mutex->ReleaseSync(0);
      check(hr, "converting a frame");
      texture.state = State::Converting;
      return i;
    }
    return -1;
  }

 private:
  Graphics graphics;
  HANDLE app;
  com_ptr<ID3D11VideoProcessorEnumerator> formats;
  com_ptr<ID3D11VideoProcessor> converter;

  void createConverter() {
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
    desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    desc.InputWidth = layout.content.Width;
    desc.InputHeight = layout.content.Height;
    desc.OutputWidth = layout.width;
    desc.OutputHeight = layout.height;
    desc.InputFrameRate = desc.OutputFrameRate = {60, 1};
    desc.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
    check(graphics.video->CreateVideoProcessorEnumerator(&desc, formats.put()), "CreateVideoProcessorEnumerator");
    check(graphics.video->CreateVideoProcessor(formats.get(), 0, converter.put()), "CreateVideoProcessor");
    ID3D11VideoContext1 &context = *graphics.videoContext;
    context.VideoProcessorSetStreamColorSpace1(converter.get(), 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
    context.VideoProcessorSetOutputColorSpace1(converter.get(), DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
    context.VideoProcessorSetStreamAutoProcessingMode(converter.get(), 0, FALSE);
    context.VideoProcessorSetStreamFrameFormat(converter.get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
  }

  void createTexture(Texture &texture) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = layout.width;
    desc.Height = layout.height;
    desc.MipLevels = desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_NV12;
    desc.SampleDesc.Count = 1;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX | D3D11_RESOURCE_MISC_SHARED_NTHANDLE;
    com_ptr<ID3D11Texture2D> picture;
    check(graphics.device->CreateTexture2D(&desc, nullptr, picture.put()), "creating a shared texture");
    texture.mutex = picture.as<IDXGIKeyedMutex>();

    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view{};
    view.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    check(graphics.video->CreateVideoProcessorOutputView(picture.get(), formats.get(), &view, texture.output.put()),
          "CreateVideoProcessorOutputView");

    winrt::handle shared;
    check(picture.as<IDXGIResource1>()->CreateSharedHandle(
              nullptr, DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE, nullptr, shared.put()),
          "sharing a texture");
    checkWin32(DuplicateHandle(GetCurrentProcess(), shared.get(), app, &texture.remote, 0, FALSE, DUPLICATE_SAME_ACCESS),
               "giving GameShare a texture");
  }

  HRESULT blit(const Picture &picture, const Texture &texture) {
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
    desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    com_ptr<ID3D11VideoProcessorInputView> input;
    HRESULT hr = graphics.video->CreateVideoProcessorInputView(picture.texture.get(), formats.get(), &desc, input.put());
    if (FAILED(hr)) return hr;
    graphics.videoContext->VideoProcessorSetStreamSourceRect(converter.get(), 0, TRUE, &picture.crop);
    D3D11_VIDEO_PROCESSOR_STREAM stream{};
    stream.Enable = TRUE;
    stream.pInputSurface = input.get();
    return graphics.videoContext->VideoProcessorBlt(converter.get(), texture.output.get(), 0, 1, &stream);
  }

  void closeHandles() {
    for (Texture &texture : textures) {
      if (texture.remote) DuplicateHandle(app, texture.remote, nullptr, nullptr, 0, FALSE, DUPLICATE_CLOSE_SOURCE);
      texture.remote = nullptr;
    }
  }
};

// ---- the capture

struct Options {
  HWND window = nullptr;
  DWORD app = 0;
  int fps = 0, height = 0;
  unsigned vendor = 0, device = 0;  // 0: the default graphics card
};

static bool validQuality(int fps, int height) { return fps >= 1 && fps <= 240 && height >= (int)kSmallest; }

class Capture {
 public:
  explicit Capture(const Options &options)
      : window(options.window), windowThread(GetWindowThreadProcessId(window, nullptr)), fps(options.fps),
        maxHeight(options.height) {
    app.attach(OpenProcess(PROCESS_DUP_HANDLE, FALSE, options.app));
    checkWin32((bool)app, "GameShare's process not found");
    openGraphics(options);
    openWindow();
  }

  void run() {
    try {
      captureUntilClosed();
    } catch (...) {
      awaitTextures();
      throw;
    }
    awaitTextures();
  }

 private:
  struct Conversion {
    int index;
    UINT64 fence;
    long long time;
  };

  HWND window;
  DWORD windowThread;  // see sameWindow
  int fps, maxHeight;
  winrt::handle app;
  Graphics graphics;
  com_ptr<ID3D11Fence> fence;
  UINT64 fenceValue = 0;

  wdx::Direct3D11::IDirect3DDevice captureDevice{nullptr};
  wgc::GraphicsCaptureItem item{nullptr};
  wgc::Direct3D11CaptureFramePool pool{nullptr};
  wgc::GraphicsCaptureSession session{nullptr};
  SizeInt32 poolSize{};

  Picture newest;
  RECT frameLine{};                            // see measureFrameLine
  std::unique_ptr<Ring> ring;
  std::vector<std::unique_ptr<Ring>> retired;  // replaced, but GameShare still has some of the textures
  std::deque<Conversion> converting;           // on the card, all from the current ring
  int generation = 0;
  long long nextRingAt = 0;
  double nextFrameAt = 0;
  long long repeatAt = 0;
  long long lastTime = 0;

  void openGraphics(const Options &options) {
    com_ptr<IDXGIAdapter1> adapter;
    if (options.vendor) {
      com_ptr<IDXGIFactory1> factory;
      check(CreateDXGIFactory1(IID_PPV_ARGS(factory.put())), "CreateDXGIFactory1");
      for (UINT i = 0;; i++) {
        adapter = nullptr;
        check(factory->EnumAdapters1(i, adapter.put()), "graphics card not found");
        DXGI_ADAPTER_DESC1 desc;
        check(adapter->GetDesc1(&desc), "IDXGIAdapter1::GetDesc1");
        if (desc.VendorId == options.vendor && desc.DeviceId == options.device) break;
      }
    }
    com_ptr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(adapter.get(), adapter ? D3D_DRIVER_TYPE_UNKNOWN : D3D_DRIVER_TYPE_HARDWARE, nullptr,
                            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, graphics.device.put(),
                            nullptr, context.put()),
          "D3D11CreateDevice");
    // Windows copies frames with this same device, on threads of its own.
    graphics.device.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
    graphics.context = context.as<ID3D11DeviceContext4>();
    graphics.video = graphics.device.as<ID3D11VideoDevice>();
    graphics.videoContext = context.as<ID3D11VideoContext1>();
    check(graphics.device.as<ID3D11Device5>()->CreateFence(0, D3D11_FENCE_FLAG_NONE, IID_PPV_ARGS(fence.put())),
          "CreateFence");

    auto dxgi = graphics.device.as<IDXGIDevice>();
    // Our small job shouldn't wait behind a game that fills the card. If
    // Windows says no, the capture still works, only slower.
    dxgi->SetGPUThreadPriority(7);
    com_ptr<IDXGIAdapter> used;
    check(dxgi->GetAdapter(used.put()), "IDXGIDevice::GetAdapter");
    DXGI_ADAPTER_DESC desc;
    check(used->GetDesc(&desc), "IDXGIAdapter::GetDesc");
    fprintf(stderr, "INFO adapter %s\n", winrt::to_string(desc.Description).c_str());
    fflush(stderr);

    com_ptr<::IInspectable> inspectable;
    check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), inspectable.put()), "CreateDirect3D11DeviceFromDXGIDevice");
    captureDevice = inspectable.as<wdx::Direct3D11::IDirect3DDevice>();
  }

  void openWindow() {
    auto interop = winrt::get_activation_factory<wgc::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    check(interop->CreateForWindow(window, winrt::guid_of<wgc::GraphicsCaptureItem>(), winrt::put_abi(item)),
          "this window can't be captured");
    item.Closed([](auto &&, auto &&) {
      inbox.windowClosed = true;
      SetEvent(inbox.wake);
    });
    // Not item.Size(): it counts the invisible edge, and has been seen to be 0x0
    // for a good window. A wrong guess is put right by the first frame.
    RECT visible{};
    DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &visible, sizeof visible);
    poolSize = {std::max(1, (int)(visible.right - visible.left)), std::max(1, (int)(visible.bottom - visible.top))};
    pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(
        captureDevice, wdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, kPoolFrames, poolSize);
    pool.FrameArrived([](auto &&, auto &&) { SetEvent(inbox.wake); });
    session = pool.CreateCaptureSession(item);
    // Windows 11 can leave out the yellow outline around a captured window.
    if (auto borderless = session.try_as<wgc::IGraphicsCaptureSession3>()) {
      try {
        borderless.IsBorderRequired(false);
      } catch (const winrt::hresult_error &) {
        // Not allowed here: an outline is no reason to give up.
      }
    }
  }

  void captureUntilClosed() {
    session.StartCapture();
    for (long long wakeAt = 0;;) {
      long long ms = std::clamp((wakeAt - now()) / 1000 + 1, 1LL, kRepeatAfter / 1000);
      WaitForSingleObject(inbox.wake, (DWORD)ms);
      if (inbox.stdinClosed) return;
      // C ends the share for everyone, while an error only makes GameShare capture
      // some other way. So it takes more than Windows' word that the window closed.
      const bool closed = inbox.windowClosed;
      if (closed) {
        for (long long deadline = now() + kClosing; sameWindow() && now() < deadline;) Sleep(10);
      }
      // Asked every time: Windows says nothing if the window was gone before we listened.
      if (closed ? !sameWindow() : !IsWindow(window)) {
        say("C");
        return;
      }
      if (closed) throw std::runtime_error("Windows ended the capture of a window that is still there");
      for (const std::string &line : inbox.take()) obey(line);
      announceConverted();
      bool fresh = takeNewest();
      wakeAt = deliver(fresh);
    }
  }

  // Windows gives the number of a closed window to a new one sooner or later. The
  // thread that owns it tells them apart, unless that same thread opened both.
  // Only asked once Windows says ours closed, in case an open window can change threads.
  bool sameWindow() const { return windowThread && GetWindowThreadProcessId(window, nullptr) == windowThread; }

  // Our handles in GameShare's process close when we leave. It may still have to
  // open one for a picture we announced, and by then the number could belong to
  // something else. It closes our stdin once it's done with us.
  void awaitTextures() {
    auto out = [&] {
      return (ring && ring->has(Ring::State::WithApp)) || !retired.empty();
    };
    for (long long deadline = now() + kFarewell; !inbox.stdinClosed && out() && now() < deadline;) {
      WaitForSingleObject(inbox.wake, 10);
      for (const std::string &line : inbox.take()) obey(line);
    }
  }

  void obey(const std::string &line) {
    int a, b;
    if (sscanf_s(line.c_str(), "R %d %d", &a, &b) == 2) {
      giveBack(a, b);
    } else if (sscanf_s(line.c_str(), "Q %d %d", &a, &b) == 2 && validQuality(a, b)) {
      fps = a;
      maxHeight = b;
      if (!newest.frame) return;
      // If the picture we have would come out too small, it goes on as it was.
      Layout layout = layoutFor(newest.layout.content, newest.crop, maxHeight);
      if (!layout.tooSmall()) newest.layout = layout;
    }
  }

  void giveBack(int ringGeneration, int index) {
    if (index < 0 || index >= kTextures) return;
    auto release = [&](Ring &from) {
      Ring::Texture &texture = from.textures[index];
      if (from.generation == ringGeneration && texture.state == Ring::State::WithApp) texture.state = Ring::State::Free;
    };
    if (ring) release(*ring);
    for (auto &old : retired) release(*old);
    retired.erase(std::remove_if(retired.begin(), retired.end(),
                                 [](const auto &old) { return !old->has(Ring::State::WithApp); }),
                  retired.end());
  }

  // GameShare only hears about a picture once the card has finished it.
  void announceConverted() {
    while (!converting.empty() && fence->GetCompletedValue() >= converting.front().fence) {
      Conversion done = converting.front();
      converting.pop_front();
      ring->textures[done.index].state = Ring::State::WithApp;
      say("F " + std::to_string(ring->generation) + " " + std::to_string(done.index) + " " + std::to_string(done.time));
    }
  }

  // Keeps the last usable frame Windows has for us. False if there was none.
  bool takeNewest() {
    bool found = false;
    while (auto frame = pool.TryGetNextFrame()) {
      if (IsIconic(window)) continue;  // on its way to the taskbar: keep the last real picture
      SizeInt32 content = frame.ContentSize();
      if (content.Width < 1 || content.Height < 1) continue;
      if (content != poolSize) {
        poolSize = content;
        pool.Recreate(captureDevice, wdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, kPoolFrames, poolSize);
      }
      com_ptr<ID3D11Texture2D> texture;
      check(frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>()->GetInterface(
                IID_PPV_ARGS(texture.put())),
            "reading a frame");
      D3D11_TEXTURE2D_DESC desc;
      texture->GetDesc(&desc);
      // Just after the window grows, frames still come in textures of the old
      // size, with the rest of the window cut off.
      if ((int)desc.Width < content.Width || (int)desc.Height < content.Height) continue;

      measureFrameLine(content);
      RECT crop{frameLine.left, frameLine.top, content.Width - frameLine.right, content.Height - frameLine.bottom};
      if (crop.right <= crop.left || crop.bottom <= crop.top) continue;
      Layout layout = layoutFor(content, crop, maxHeight);
      if (layout.tooSmall()) continue;  // the last good picture goes on being repeated
      newest = {frame, texture, crop, layout, frame.SystemRelativeTime().count() / 10};
      found = true;
    }
    return found;
  }

  // Frames hold the window's visible bounds, without the invisible edge used
  // for resizing. Those bounds include a grey line, 1 px wide, that Windows
  // draws around most windows: leave it out where the window's own contents
  // start right after it. A larger gap is a title bar or a scroll bar, and stays.
  void measureFrameLine(SizeInt32 content) {
    RECT visible, client;
    POINT origin{};
    if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &visible, sizeof visible)) ||
        !GetClientRect(window, &client) || !ClientToScreen(window, &origin)) return;
    // Mid-resize the window can already be ahead of this frame: keep what we know.
    if (visible.right - visible.left != content.Width || visible.bottom - visible.top != content.Height) return;
    auto line = [](LONG gap) -> LONG { return gap == 1 ? 1 : 0; };
    frameLine = {line(origin.x - visible.left), line(origin.y - visible.top),
                 line(visible.right - origin.x - client.right), line(visible.bottom - origin.y - client.bottom)};
  }

  // Sends the newest picture if it's time to. Returns when to look again, even
  // if nothing happens until then.
  long long deliver(bool fresh) {
    long long time = now();
    const long long idle = time + kRepeatAfter;
    if (!newest.frame) return idle;
    if (!ring || !(ring->layout == newest.layout)) {
      // Each set costs memory on the card. If GameShare falls behind, wait for it:
      // a texture coming back wakes us.
      if (retired.size() >= kRetiredRings) return idle;
      if (time < nextRingAt) return nextRingAt;
      replaceRing(newest.layout);
      nextRingAt = time + kRingInterval;
      repeatAt = 0;  // show the new size right away, even if the window is still
    }
    if ((fresh && time >= nextFrameAt - kEarly) || time >= repeatAt) {
      int index = ring->convert(newest);
      if (index >= 0) {
        // Windows stamps frames a few ms ahead, so a repeat could go back in time.
        lastTime = std::max(lastTime + 1, fresh ? newest.time : time);
        converting.push_back({index, ++fenceValue, lastTime});
        check(graphics.context->Signal(fence.get(), fenceValue), "ID3D11DeviceContext4::Signal");
        graphics.context->Flush();
        check(fence->SetEventOnCompletion(fenceValue, inbox.wake), "ID3D11Fence::SetEventOnCompletion");
        repeatAt = time + kRepeatAfter;
        double period = 1e6 / fps;
        nextFrameAt += period;
        if (nextFrameAt < time - period) nextFrameAt = (double)time;
      }
    }
    return ring->has(Ring::State::Free) ? repeatAt : idle;
  }

  void replaceRing(const Layout &layout) {
    auto fresh = std::make_unique<Ring>(graphics, app.get(), generation + 1, layout);
    // Pictures of the old size that GameShare hasn't heard about are dropped.
    converting.clear();
    if (ring && ring->has(Ring::State::WithApp)) retired.push_back(std::move(ring));
    ring = std::move(fresh);
    generation++;
    say(ring->announcement());
  }
};

static bool parse(int argc, char **argv, Options &options) {
  if (argc < 5 || argc > 6) return false;
  options.window = (HWND)(ULONG_PTR)_strtoui64(argv[1], nullptr, 10);
  options.app = strtoul(argv[2], nullptr, 10);
  options.fps = atoi(argv[3]);
  options.height = atoi(argv[4]);
  if (argc == 6) {
    // Strict: with the wrong card the picture can be black, with no error.
    char extra;
    if (sscanf_s(argv[5], "%u:%u%c", &options.vendor, &options.device, &extra, 1u) != 2 || !options.vendor) return false;
  }
  return validQuality(options.fps, options.height);
}

static int fail(const char *what) {
  fprintf(stderr, "ERROR %s\n", what);
  return 1;
}

int main(int argc, char **argv) {
  Options options;
  if (!parse(argc, argv, options)) {
    return fail("usage: GameShareCapture.exe <hwnd> <pid> <fps> <height> [<vendorId>:<deviceId>]");
  }
  try {
    // Window measures in real pixels, like the frames.
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    winrt::handle stdinReader(CreateThread(nullptr, 0, readStdin, nullptr, 0, nullptr));
    checkWin32((bool)stdinReader, "CreateThread");
    Capture(options).run();
    return 0;
  } catch (const winrt::hresult_error &e) {
    char code[20];
    snprintf(code, sizeof code, " (0x%08x)", (unsigned)e.code());
    return fail((winrt::to_string(e.message()) + code).c_str());
  } catch (const std::exception &e) {
    return fail(e.what());
  }
}
