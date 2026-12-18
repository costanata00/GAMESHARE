// GameShareInput.exe: lets a friend drive this PC during a remote-control
// session. GameShare validates every event first (remote-control.js) and pipes
// it here as one text line; we inject it with SendInput.
//
//   GameShareInput.exe screen <left> <top> <width> <height>  -> a shared monitor,
//                                                              in physical pixels
//   GameShareInput.exe window <hwnd>                         -> a shared window,
//                                                              followed as it moves
//
// Lines on stdin (anything else is ignored):
//   m <x> <y>          pointer to x, y in 0..65535 across the shared picture
//   r <dx> <dy>        relative move in pixels (Game mouse)
//   b <button> <down>  DOM button 0..4 (left, middle, right, back, forward)
//   w <dx> <dy>        wheel in notches, positive dy = scroll down
//   k <scan> <ext> <down>  Set-1 scan code, ext = extended key (arrows, right Ctrl...)
//   u                  release every key and button we pressed
//
// Writes "READY" to stderr once started. If the shared window closes, releases
// everything, writes "GONE\n" to stdout and exits 3. If the sharer physically
// presses Ctrl+Shift+F12, releases everything, writes "KILL\n" to stdout and
// exits 4. When stdin closes (GameShare stopped the session, or died) it releases
// everything and exits, so a key can never stay held down after a session.
//
// A shared window is brought to the front at start (right after Allow, GameShare
// itself covers it) and again before each button press if something else is in
// front, so the friend's clicks and keys land on what they see.
//
// Build (from Linux): x86_64-w64-mingw32-g++ -O2 -static -municode -o GameShareInput.exe input.cpp -ldwmapi
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dwmapi.h>
#include <cstdio>
#include <cstdlib>
#include <cwchar>

static bool g_window = false;
static HWND g_hwnd = nullptr;
static RECT g_screen = {0, 0, 0, 0};

// Everything that touches what is held, or calls SendInput, runs under this lock:
// the window watcher thread may release and exit while the main thread injects.
static CRITICAL_SECTION g_lock;
static bool g_button[5] = {false, false, false, false, false};
static bool g_key[512] = {false}; // index = scan + 256 * ext
// Set (without the lock) once the sharer pressed the kill switch: inject nothing more.
static volatile LONG g_kill = 0;

static void inject(INPUT *in, UINT n) { SendInput(n, in, sizeof(INPUT)); }

static void sendButton(int b, bool down) {
  INPUT in = {};
  in.type = INPUT_MOUSE;
  switch (b) {
    case 0: in.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
    case 1: in.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
    case 2: in.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
    case 3:
    case 4:
      in.mi.dwFlags = down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP;
      in.mi.mouseData = b == 3 ? XBUTTON1 : XBUTTON2;
      break;
    default: return;
  }
  inject(&in, 1);
}

static void sendKey(int scan, int ext, bool down) {
  INPUT in = {};
  in.type = INPUT_KEYBOARD;
  in.ki.wScan = (WORD)scan;
  in.ki.dwFlags = KEYEVENTF_SCANCODE | (ext ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP);
  inject(&in, 1);
}

// Lift everything we pressed and haven't let go of. Caller holds g_lock.
static void releaseAll() {
  for (int i = 0; i < 512; i++) {
    if (g_key[i]) { g_key[i] = false; sendKey(i & 255, i >> 8, false); }
  }
  for (int b = 0; b < 5; b++) {
    if (g_button[b]) { g_button[b] = false; sendButton(b, false); }
  }
}

static void gone() {
  // Caller holds g_lock (it is never released: we exit).
  releaseAll();
  DWORD written;
  WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "GONE\n", 5, &written, nullptr);
  ExitProcess(3);
}

static HWND rootOf(HWND h) {
  HWND r = GetAncestor(h, GA_ROOTOWNER);
  return r ? r : h;
}

// Puts the shared window in front, unless it (or one of its own popups, say a
// game's dialog) already is. Caller holds g_lock, or nothing else runs yet.
static void bringToFront() {
  if (!g_window) return;
  // Async: a hung app must not stall us while we hold the lock (and with it any release).
  if (IsIconic(g_hwnd)) ShowWindowAsync(g_hwnd, SW_RESTORE);
  HWND fg = GetForegroundWindow();
  if (fg && rootOf(fg) == rootOf(g_hwnd)) return;
  if (SetForegroundWindow(g_hwnd)) return;
  // Windows only lets a process take the foreground in some cases: at start we
  // were launched by the foreground app (GameShare), later we may not be. Being
  // the source of the last input is another such case, and a move of zero
  // pixels counts while changing nothing (a known workaround, used by PowerToys).
  INPUT in = {};
  in.type = INPUT_MOUSE;
  in.mi.dwFlags = MOUSEEVENTF_MOVE;
  inject(&in, 1);
  SetForegroundWindow(g_hwnd);
}

// The rectangle 'm' points are spread over, in physical pixels. False = skip the move.
static bool targetRect(RECT *r) {
  if (!g_window) { *r = g_screen; return true; }
  if (!IsWindow(g_hwnd)) gone();
  if (IsIconic(g_hwnd)) return false; // minimised: there's nothing on screen to point at
  // The frame the capture shows, without the invisible resize borders GetWindowRect includes.
  if (FAILED(DwmGetWindowAttribute(g_hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, r, sizeof *r)) && !GetWindowRect(g_hwnd, r))
    return false;
  return r->right > r->left && r->bottom > r->top;
}

static void moveTo(long x, long y) {
  RECT t;
  if (!targetRect(&t)) return;
  long w = t.right - t.left, h = t.bottom - t.top;
  long px = t.left + (long)((double)x * (w - 1) / 65535.0 + 0.5);
  long py = t.top + (long)((double)y * (h - 1) / 65535.0 + 0.5);
  // Absolute input is 0..65535 across the whole virtual desktop (all monitors), so
  // monitors left of or above the primary one work too. Windows turns n back into
  // floor(n * size / 65536), so round up to land on exactly the pixel we mean.
  long vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
  long vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (vw <= 0 || vh <= 0) return;
  long long nx = ((long long)(px - vx) * 65536 + vw - 1) / vw;
  long long ny = ((long long)(py - vy) * 65536 + vh - 1) / vh;
  INPUT in = {};
  in.type = INPUT_MOUSE;
  in.mi.dx = (LONG)(nx < 0 ? 0 : nx > 65535 ? 65535 : nx);
  in.mi.dy = (LONG)(ny < 0 ? 0 : ny > 65535 ? 65535 : ny);
  in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  inject(&in, 1);
}

// "12 -3 0" -> numbers, strictly: single spaces, optional minus, digits only.
// Returns how many were read, or -1 if the text is anything else.
static int parseInts(const char *s, long *out, int max) {
  int n = 0;
  while (*s) {
    if (*s != ' ' || n == max) return -1;
    s++;
    bool neg = *s == '-';
    if (neg) s++;
    if (*s < '0' || *s > '9') return -1;
    long v = 0;
    for (int digits = 0; *s >= '0' && *s <= '9'; s++) {
      if (++digits > 6) return -1; // nothing valid is that long
      v = v * 10 + (*s - '0');
    }
    out[n++] = neg ? -v : v;
  }
  return n;
}

static bool within(long v, long lo, long hi) { return v >= lo && v <= hi; }

// One line, already without its newline. The same ranges as isHelperLine in
// remote-control.js: GameShare checks too, this is the last line of defence.
static void handle(const char *line) {
  if (g_kill) return; // the kill switch is releasing everything and exiting
  if (line[0] == 'u' && line[1] == 0) { releaseAll(); return; }
  if (!line[0]) return;
  long a[3];
  int n = parseInts(line + 1, a, 3);
  switch (line[0]) {
    case 'm':
      if (n == 2 && within(a[0], 0, 65535) && within(a[1], 0, 65535)) moveTo(a[0], a[1]);
      break;
    case 'r':
      if (n == 2 && within(a[0], -2000, 2000) && within(a[1], -2000, 2000) && (a[0] || a[1])) {
        INPUT i = {};
        i.type = INPUT_MOUSE;
        i.mi.dx = a[0];
        i.mi.dy = a[1];
        i.mi.dwFlags = MOUSEEVENTF_MOVE;
        inject(&i, 1);
      }
      break;
    case 'b':
      if (n == 2 && within(a[0], 0, 4) && within(a[1], 0, 1)) {
        if (a[1]) bringToFront(); // the sharer may have clicked something else since
        g_button[a[0]] = a[1] != 0;
        sendButton((int)a[0], a[1] != 0);
      }
      break;
    case 'w':
      if (n == 2 && within(a[0], -10, 10) && within(a[1], -10, 10)) {
        INPUT i[2] = {};
        UINT c = 0;
        if (a[1]) {
          i[c].type = INPUT_MOUSE;
          i[c].mi.dwFlags = MOUSEEVENTF_WHEEL;
          i[c].mi.mouseData = (DWORD)(-a[1] * WHEEL_DELTA); // the wheel's "up" is positive
          c++;
        }
        if (a[0]) {
          i[c].type = INPUT_MOUSE;
          i[c].mi.dwFlags = MOUSEEVENTF_HWHEEL;
          i[c].mi.mouseData = (DWORD)(a[0] * WHEEL_DELTA);
          c++;
        }
        if (c) inject(i, c);
      }
      break;
    case 'k':
      if (n == 3 && within(a[0], 1, 255) && within(a[1], 0, 1) && within(a[2], 0, 1)) {
        g_key[a[0] + 256 * a[1]] = a[2] != 0;
        sendKey((int)a[0], (int)a[1], a[2] != 0);
      }
      break;
  }
}

// Notice a closed window even while only keys are being sent (moves check too).
static DWORD WINAPI watchWindow(LPVOID) {
  for (;;) {
    Sleep(250);
    if (!IsWindow(g_hwnd)) {
      EnterCriticalSection(&g_lock);
      gone();
    }
  }
}

// The kill switch, Ctrl+Shift+F12 on the sharer's own keyboard. GameShare also
// registers it as a hot key, but a hot key needs the modifiers in exactly that
// state, and the friend can change that state with injected keys (holding Alt or
// the Windows key, or spamming Ctrl and Shift key-ups). So we watch the keyboard
// ourselves and count only keys that weren't injected. The hook never swallows a
// key: it only looks.
static bool g_ctrl[2] = {false, false}, g_shift[2] = {false, false}, g_f12 = false;
static HHOOK g_hook = nullptr;
static HANDLE g_hookReady = nullptr;

static LRESULT CALLBACK keyHook(int code, WPARAM wp, LPARAM lp) {
  if (code == HC_ACTION) {
    const KBDLLHOOKSTRUCT *k = (const KBDLLHOOKSTRUCT *)lp;
    if (!(k->flags & LLKHF_INJECTED)) {
      bool down = wp == WM_KEYDOWN || wp == WM_SYSKEYDOWN;
      switch (k->vkCode) {
        case VK_LCONTROL: case VK_CONTROL: g_ctrl[0] = down; break;
        case VK_RCONTROL: g_ctrl[1] = down; break;
        case VK_LSHIFT: case VK_SHIFT: g_shift[0] = down; break;
        case VK_RSHIFT: g_shift[1] = down; break;
        case VK_F12: g_f12 = down; break;
      }
      // Only flag it here: a hook that takes long is dropped by Windows without a word.
      if (down && (g_ctrl[0] || g_ctrl[1]) && (g_shift[0] || g_shift[1]) && g_f12 &&
          !InterlockedExchange(&g_kill, 1))
        PostThreadMessageW(GetCurrentThreadId(), WM_APP, 0, 0);
    }
  }
  return CallNextHookEx(nullptr, code, wp, lp);
}

static void killed() {
  // While the main thread injects (holding the lock), Windows waits for this
  // thread to run the hook, so wait for the lock without ever blocking here.
  MSG m;
  while (!TryEnterCriticalSection(&g_lock)) {
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {}
    Sleep(1);
  }
  // Leaving now anyway; unhooking first means our own releases can't wait on us.
  UnhookWindowsHookEx(g_hook);
  releaseAll();
  DWORD written;
  WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "KILL\n", 5, &written, nullptr);
  ExitProcess(4);
}

// A low-level hook runs on the thread that set it, and only while that thread
// waits for messages: so it gets a thread of its own, never blocked by stdin.
static DWORD WINAPI killSwitch(LPVOID) {
  MSG m;
  PeekMessageW(&m, nullptr, WM_USER, WM_USER, PM_NOREMOVE); // this thread's message queue
  // Keys already held when we start: nothing is injected yet, so they are physical.
  g_ctrl[0] = GetAsyncKeyState(VK_LCONTROL) < 0;
  g_ctrl[1] = GetAsyncKeyState(VK_RCONTROL) < 0;
  g_shift[0] = GetAsyncKeyState(VK_LSHIFT) < 0;
  g_shift[1] = GetAsyncKeyState(VK_RSHIFT) < 0;
  g_f12 = GetAsyncKeyState(VK_F12) < 0;
  g_hook = SetWindowsHookExW(WH_KEYBOARD_LL, keyHook, GetModuleHandleW(nullptr), 0);
  SetEvent(g_hookReady);
  if (!g_hook) return 0; // GameShare's hot key is still there
  while (GetMessageW(&m, nullptr, 0, 0) > 0) {
    if (m.message == WM_APP && !m.hwnd) killed();
  }
  return 0;
}

// Per-monitor DPI aware, so the rectangles and the virtual desktop are physical
// pixels on every monitor, whatever its scaling. Looked up at run time: the call
// only exists from Windows 10 1703 (linking it directly would stop the helper
// from starting at all on older systems), which fall back to older versions.
static void dpiAware() {
  typedef BOOL(WINAPI * SetCtxFn)(HANDLE);
  typedef HRESULT(WINAPI * SetAwareFn)(int);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  SetCtxFn setCtx = user32 ? (SetCtxFn)(void *)GetProcAddress(user32, "SetProcessDpiAwarenessContext") : nullptr;
  if (setCtx && setCtx((HANDLE)(LONG_PTR)-4)) return; // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  HMODULE shcore = LoadLibraryW(L"shcore.dll");     // Windows 8.1+
  SetAwareFn setAware = shcore ? (SetAwareFn)(void *)GetProcAddress(shcore, "SetProcessDpiAwareness") : nullptr;
  if (setAware && SUCCEEDED(setAware(2))) return;    // PROCESS_PER_MONITOR_DPI_AWARE
  SetProcessDPIAware();
}

static bool argLong(const wchar_t *s, long long *out) {
  if (!s || !*s) return false;
  wchar_t *end = nullptr;
  *out = wcstoll(s, &end, 10);
  return end && *end == 0;
}

int wmain(int argc, wchar_t **argv) {
  dpiAware();
  long long v[4];
  if (argc == 6 && !wcscmp(argv[1], L"screen") && argLong(argv[2], &v[0]) && argLong(argv[3], &v[1]) &&
      argLong(argv[4], &v[2]) && argLong(argv[5], &v[3]) && v[2] > 0 && v[3] > 0 && v[2] < 100000 &&
      v[3] < 100000 && v[0] > -100000 && v[0] < 100000 && v[1] > -100000 && v[1] < 100000) {
    g_screen = {(LONG)v[0], (LONG)v[1], (LONG)(v[0] + v[2]), (LONG)(v[1] + v[3])};
  } else if (argc == 3 && !wcscmp(argv[1], L"window") && argLong(argv[2], &v[0]) && v[0] > 0) {
    g_window = true;
    g_hwnd = (HWND)(ULONG_PTR)v[0];
    if (!IsWindow(g_hwnd)) {
      fprintf(stderr, "ERROR no such window\n");
      return 2;
    }
  } else {
    fprintf(stderr, "ERROR usage: GameShareInput.exe screen <left> <top> <width> <height> | window <hwnd>\n");
    return 2;
  }
  InitializeCriticalSection(&g_lock);
  // The kill switch is live before GameShare hears READY (and shows the banner).
  g_hookReady = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (g_hookReady && CreateThread(nullptr, 0, killSwitch, nullptr, 0, nullptr))
    WaitForSingleObject(g_hookReady, 2000);
  if (g_window) {
    bringToFront(); // allowed now: the app in front (GameShare) started us
    CreateThread(nullptr, 0, watchWindow, nullptr, 0, nullptr);
  }
  fprintf(stderr, "READY\n");
  fflush(stderr);

  // Lines can arrive split across reads, or several in one read.
  HANDLE inp = GetStdHandle(STD_INPUT_HANDLE);
  char buf[4096];
  char line[64];
  size_t len = 0;
  bool tooLong = false; // drop the rest of an over-long or NUL-carrying (so malformed) line
  DWORD got;
  while (ReadFile(inp, buf, sizeof buf, &got, nullptr) && got > 0) {
    EnterCriticalSection(&g_lock);
    for (DWORD i = 0; i < got; i++) {
      char c = buf[i];
      if (c == '\n') {
        if (!tooLong) {
          if (len && line[len - 1] == '\r') len--;
          line[len] = 0;
          handle(line);
        }
        len = 0;
        tooLong = false;
      } else if (!tooLong) {
        if (c && len < sizeof line - 1) line[len++] = c;
        else tooLong = true; // a NUL or more than fits: not a line we send
      }
    }
    LeaveCriticalSection(&g_lock);
  }
  // stdin closed: GameShare ended the session or is gone. Never leave anything held.
  EnterCriticalSection(&g_lock);
  releaseAll();
  return 0;
}
