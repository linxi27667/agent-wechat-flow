import { createHash } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { removeDirQuietly, removeFileQuietly } from '../utils/quietFs.js'
import { maskSecrets } from './safety.js'
import { acquireStateLock } from './sendStore.js'
import type { SendDeliveryState, SendItem, SendItemResult, SendRetrySafety } from './send.js'

const execFileAsync = promisify(execFile)

const CSHARP_HELPER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

internal static class Program {
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool SetProcessDPIAware();

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  [DllImport("shcore.dll")]
  private static extern int SetProcessDpiAwareness(int awareness);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

  [StructLayout(LayoutKind.Sequential)]
  private struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  private static string s_dpiAwareness = "unaware";
  private static readonly object s_rngLock = new object();
  private static readonly Random s_rng = new Random();

  private static double NextUniform() {
    lock (s_rngLock) {
      return s_rng.NextDouble();
    }
  }

  private static double NextStandardNormal() {
    double u1 = 1.0 - NextUniform();
    double u2 = 1.0 - NextUniform();
    if (u1 < 1e-12) u1 = 1e-12;
    return Math.Sqrt(-2.0 * Math.Log(u1)) * Math.Cos(2.0 * Math.PI * u2);
  }

  private static int NextJitterMs(int minMs, int maxMs) {
    if (maxMs <= minMs) return Math.Max(0, minMs);
    double mean = (minMs + maxMs) * 0.5;
    double std = (maxMs - minMs) / 6.0;
    double val = mean + NextStandardNormal() * std;
    if (val < minMs) val = minMs;
    if (val > maxMs) val = maxMs;
    return (int)Math.Round(val);
  }

  private static int NextGaussianOffset(int maxRadiusPx) {
    if (maxRadiusPx <= 0) return 0;
    double std = maxRadiusPx / 2.2;
    double val = NextStandardNormal() * std;
    if (val < -maxRadiusPx) val = -maxRadiusPx;
    if (val > maxRadiusPx) val = maxRadiusPx;
    return (int)Math.Round(val);
  }

  private static string EnablePerMonitorDpiAwareness() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return "per-monitor-v2"; } catch {}
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-3))) return "per-monitor"; } catch {}
    try { if (SetProcessDpiAwareness(2) == 0) return "per-monitor"; } catch {}
    try { if (SetProcessDPIAware()) return "system"; } catch {}
    return "unaware";
  }

  private sealed class HumanActivityException : Exception {
    public HumanActivityException(string message) : base(message) {}
  }

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentProcessId();

  [DllImport("kernel32.dll")]
  private static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr GetThreadDesktop(uint dwThreadId);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool CloseDesktop(IntPtr hDesktop);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern int GetWindowTextLengthW(IntPtr hWnd);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
  private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
  private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll")]
  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  private static uint GetWindowExStyle(IntPtr hWnd) {
    try {
      if (IntPtr.Size == 8) {
        return unchecked((uint)GetWindowLongPtr64(hWnd, -20).ToInt64());
      }
      return unchecked((uint)GetWindowLong32(hWnd, -20));
    } catch {
      return 0;
    }
  }

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

  [DllImport("user32.dll")]
  private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool AllowSetForegroundWindow(int dwProcessId);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  [DllImport("user32.dll")]
  private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("user32.dll")]
  private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  [DllImport("user32.dll")]
  private static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")]
  private static extern short GetAsyncKeyState(int vKey);

  [DllImport("user32.dll")]
  private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll")]
  private static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamR;
  }

  [StructLayout(LayoutKind.Explicit)]
  private struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT {
    public uint type;
    public INPUTUNION U;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT {
    public int X;
    public int Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  private const int UOI_NAME = 2;
  private const uint DESKTOP_READOBJECTS = 0x0001;
  private const int SW_SHOW = 5;
  private const int SW_RESTORE = 9;
  private const uint MONITOR_DEFAULTTONEAREST = 2;
  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOZORDER = 0x0004;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint GW_OWNER = 4;
  private const uint WS_EX_TRANSPARENT = 0x00000020;
  private const uint WS_EX_NOACTIVATE = 0x08000000;
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;
  private const uint MOUSEEVENTF_MOVE = 0x0001;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  private const int SM_XVIRTUALSCREEN = 76;
  private const int SM_YVIRTUALSCREEN = 77;
  private const int SM_CXVIRTUALSCREEN = 78;
  private const int SM_CYVIRTUALSCREEN = 79;
  private const byte VK_BACK = 0x08;
  private const byte VK_RETURN = 0x0D;
  private const byte VK_SHIFT = 0x10;
  private const byte VK_CONTROL = 0x11;
  private const byte VK_MENU = 0x12;
  private const byte VK_ESCAPE = 0x1B;
  private const int VK_LBUTTON = 0x01;
  private const int VK_RBUTTON = 0x02;
  private const int VK_CAPITAL = 0x14;

  private static string JsonEscape(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    foreach (char c in s) {
      switch (c) {
        case '\\': sb.Append("\\\\"); break;
        case '"': sb.Append("\\\""); break;
        case '\r': sb.Append("\\r"); break;
        case '\n': sb.Append("\\n"); break;
        case '\t': sb.Append("\\t"); break;
        default:
          if (c < 0x20) sb.AppendFormat(CultureInfo.InvariantCulture, "\\u{0:x4}", (int)c);
          else sb.Append(c);
          break;
      }
    }
    return sb.ToString();
  }

  private static bool IsWindowCloaked(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    int cloaked = 0;
    try {
      if (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0) return cloaked != 0;
    } catch {}
    return false;
  }

  private static bool TryParseWindowHandle(string raw, out IntPtr hwnd) {
    hwnd = IntPtr.Zero;
    if (string.IsNullOrEmpty(raw)) return false;
    string clean = raw.StartsWith("w-", StringComparison.OrdinalIgnoreCase) ? raw.Substring(2) : raw;
    ulong val;
    if (!ulong.TryParse(clean, NumberStyles.Integer, CultureInfo.InvariantCulture, out val)) return false;
    hwnd = new IntPtr(unchecked((long)val));
    return IsWindow(hwnd);
  }

  private static string GetDesktopName(IntPtr hDesk) {
    if (hDesk == IntPtr.Zero) return "";
    int needed = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(hDesk, UOI_NAME, sb, sb.Capacity * 2, out needed)) return "";
    return sb.ToString();
  }

  private static bool IsInteractiveDefaultDesktop(out string desktopName) {
    uint sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), out sessionId);
    desktopName = GetDesktopName(GetThreadDesktop(GetCurrentThreadId()));
    return sessionId > 0 && string.Equals(desktopName, "Default", StringComparison.OrdinalIgnoreCase);
  }

  private static int RunEnv() {
    uint sessionId = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), out sessionId);
    string threadDesktop = GetDesktopName(GetThreadDesktop(GetCurrentThreadId()));
    IntPtr hInput = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
    bool inputAccessible = hInput != IntPtr.Zero;
    string inputDesktop = "";
    if (inputAccessible) {
      inputDesktop = GetDesktopName(hInput);
      CloseDesktop(hInput);
    }
    bool isDefault = sessionId > 0 && string.Equals(threadDesktop, "Default", StringComparison.OrdinalIgnoreCase);
    var langs = new List<string>();
    try {
      foreach (var lang in OcrEngine.AvailableRecognizerLanguages) {
        langs.Add("\"" + JsonEscape(lang.LanguageTag) + "\"");
      }
    } catch {}
    Console.Out.WriteLine(
      "{\"ok\":true,\"sessionId\":" + sessionId.ToString(CultureInfo.InvariantCulture)
      + ",\"threadDesktop\":\"" + JsonEscape(threadDesktop) + "\""
      + ",\"inputDesktop\":\"" + JsonEscape(inputDesktop) + "\""
      + ",\"inputDesktopAccessible\":" + (inputAccessible ? "true" : "false")
      + ",\"isInteractiveDefaultDesktop\":" + (isDefault ? "true" : "false")
      + ",\"dpiAwareness\":\"" + JsonEscape(s_dpiAwareness) + "\""
      + ",\"ocrLanguages\":[" + string.Join(",", langs.ToArray()) + "]}"
    );
    return 0;
  }

  private static int RunListWindows(string exeCsv) {
    var wanted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (string part in (exeCsv ?? "").Split(',')) {
      string clean = part.Trim().ToLowerInvariant();
      if (!string.IsNullOrEmpty(clean)) {
        wanted.Add(clean);
        if (clean.EndsWith(".exe")) wanted.Add(clean.Substring(0, clean.Length - 4));
      }
    }

    uint mySession = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), out mySession);
    IntPtr fg = GetForegroundWindow();
    var pidNameCache = new Dictionary<uint, string>();
    var items = new List<string>();

    EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
      try {
        if (!IsWindowVisible(hwnd) || IsWindowCloaked(hwnd)) return true;
        uint pid = 0;
        GetWindowThreadProcessId(hwnd, out pid);
        if (pid == 0) return true;
        uint winSession = 0;
        try {
          if (ProcessIdToSessionId(pid, out winSession) && mySession != 0 && winSession != 0 && winSession != mySession) {
            return true;
          }
        } catch {}

        string procStem;
        if (!pidNameCache.TryGetValue(pid, out procStem)) {
          procStem = "";
          try {
            using (var p = Process.GetProcessById((int)pid)) {
              procStem = (p.ProcessName ?? "").ToLowerInvariant();
            }
          } catch {}
          pidNameCache[pid] = procStem;
        }
        if (wanted.Count > 0 && !wanted.Contains(procStem) && !wanted.Contains(procStem + ".exe")) {
          return true;
        }

        int len = GetWindowTextLengthW(hwnd);
        var titleSb = new StringBuilder(Math.Max(1, len + 2));
        GetWindowTextW(hwnd, titleSb, titleSb.Capacity);
        string title = titleSb.ToString().Trim();

        var clsSb = new StringBuilder(256);
        GetClassNameW(hwnd, clsSb, clsSb.Capacity);
        string className = clsSb.ToString().Trim();
        uint exStyle = GetWindowExStyle(hwnd);
        bool hasOwner = GetWindow(hwnd, GW_OWNER) != IntPtr.Zero;

        RECT rc;
        if (!GetWindowRect(hwnd, out rc)) return true;
        int w = rc.Right - rc.Left;
        int h = rc.Bottom - rc.Top;
        bool iconic = IsIconic(hwnd);
        string exeName = string.IsNullOrEmpty(procStem) ? "" : (procStem + ".exe");
        string hwId = "w-" + unchecked((ulong)hwnd.ToInt64()).ToString(CultureInfo.InvariantCulture);

        items.Add(
          "{\"windowId\":\"" + hwId + "\""
          + ",\"pid\":" + pid.ToString(CultureInfo.InvariantCulture)
          + ",\"exeName\":\"" + JsonEscape(exeName) + "\""
          + ",\"className\":\"" + JsonEscape(className) + "\""
          + ",\"title\":\"" + JsonEscape(title) + "\""
          + ",\"exStyle\":" + exStyle.ToString(CultureInfo.InvariantCulture)
          + ",\"hasOwner\":" + (hasOwner ? "true" : "false")
          + ",\"minimized\":" + (iconic ? "true" : "false")
          + ",\"foreground\":" + (hwnd == fg ? "true" : "false")
          + ",\"bounds\":{\"x\":" + rc.Left + ",\"y\":" + rc.Top + ",\"width\":" + w + ",\"height\":" + h + "}}"
        );
      } catch {}
      return true;
    }, IntPtr.Zero);

    Console.Out.WriteLine("{\"ok\":true,\"windows\":[" + string.Join(",", items.ToArray()) + "]}");
    return 0;
  }

  private static string FormatHandleId(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    return "w-" + unchecked((ulong)hwnd.ToInt64()).ToString(CultureInfo.InvariantCulture);
  }

  private static bool FocusWindowInternal(IntPtr hwnd, out RECT wRect, out IntPtr prevFg, out POINT prevCursor) {
    prevFg = GetForegroundWindow();
    prevCursor = new POINT();
    GetCursorPos(out prevCursor);
    wRect = new RECT();

    if (IsIconic(hwnd)) {
      ShowWindowAsync(hwnd, SW_RESTORE);
      Thread.Sleep(110);
    } else {
      ShowWindowAsync(hwnd, SW_SHOW);
    }

    if (GetWindowRect(hwnd, out wRect)) {
      IntPtr hMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
      if (hMon != IntPtr.Zero) {
        MONITORINFO mi = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
        if (GetMonitorInfoW(hMon, ref mi)) {
          RECT work = mi.rcWork;
          int curW = Math.Max(1, wRect.Right - wRect.Left);
          int curH = Math.Max(1, wRect.Bottom - wRect.Top);
          int workW = Math.Max(1, work.Right - work.Left);
          int workH = Math.Max(1, work.Bottom - work.Top);
          int newW = Math.Min(curW, workW);
          int newH = Math.Min(curH, workH);
          int newX = Math.Max(work.Left, Math.Min(wRect.Left, work.Right - newW));
          int newY = Math.Max(work.Top, Math.Min(wRect.Top, work.Bottom - newH));
          if (newX != wRect.Left || newY != wRect.Top || newW != curW || newH != curH) {
            SetWindowPos(hwnd, IntPtr.Zero, newX, newY, newW, newH, SWP_NOZORDER | SWP_NOACTIVATE);
          }
        }
      }
    }

    // Low-noise foreground activation: no AttachThreadInput, no fake VK_MENU, no TOPMOST flicker.
    if (GetForegroundWindow() != hwnd) {
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
      for (int i = 0; i < 6 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(22);

      if (GetForegroundWindow() != hwnd) {
        try { SwitchToThisWindow(hwnd, true); } catch {}
        for (int i = 0; i < 6 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(25);
      }

      if (GetForegroundWindow() != hwnd) {
        try {
          var ae = AutomationElement.FromHandle(hwnd);
          if (ae != null) ae.SetFocus();
        } catch {}
        SetForegroundWindow(hwnd);
        for (int i = 0; i < 6 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(22);
      }
    }

    GetWindowRect(hwnd, out wRect);
    return GetForegroundWindow() == hwnd;
  }

  private static void RestoreContextInternal(IntPtr prevFg, bool hasPrevCursor, int px, int py, bool restoreCursor, bool restoreFocus) {
    if (restoreCursor && hasPrevCursor) {
      SetCursorPos(px, py);
    }
    if (restoreFocus && prevFg != IntPtr.Zero && IsWindow(prevFg) && GetForegroundWindow() != prevFg) {
      SetForegroundWindow(prevFg);
      if (GetForegroundWindow() != prevFg) {
        try { SwitchToThisWindow(prevFg, true); } catch {}
      }
    }
  }

  private static int RunFocus(string hwndRaw, string pidRaw) {
    IntPtr hwnd;
    if (!TryParseWindowHandle(hwndRaw, out hwnd)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"message\":\"Window handle is no longer valid\"}");
      return 1;
    }
    uint ownerPid = 0;
    GetWindowThreadProcessId(hwnd, out ownerPid);
    if (!string.IsNullOrEmpty(pidRaw) && pidRaw != "0") {
      uint expectedPid = uint.Parse(pidRaw, CultureInfo.InvariantCulture);
      if (ownerPid != expectedPid) {
        Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"message\":\"Window PID changed\"}");
        return 1;
      }
    }
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"DESKTOP_SANDBOX_ISOLATED\",\"message\":\"Focus requires WinSta0\\\\Default\"}");
      return 1;
    }

    uint exStyle = GetWindowExStyle(hwnd);
    if ((exStyle & WS_EX_NOACTIVATE) != 0 || (exStyle & WS_EX_TRANSPARENT) != 0) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_ACTIVATABLE\",\"message\":\"Target window is non-activatable overlay/shadow\"}");
      return 1;
    }

    RECT wRect;
    IntPtr prevFg;
    POINT prevCursor;
    bool focused = FocusWindowInternal(hwnd, out wRect, out prevFg, out prevCursor);
    string prevFgId = prevFg != hwnd ? FormatHandleId(prevFg) : "";
    Console.Out.WriteLine(
      "{\"ok\":true,\"focused\":" + (focused ? "true" : "false")
      + ",\"prevForegroundWindowId\":\"" + JsonEscape(prevFgId) + "\""
      + ",\"prevCursor\":{\"x\":" + prevCursor.X + ",\"y\":" + prevCursor.Y + "}"
      + ",\"bounds\":{\"x\":" + wRect.Left + ",\"y\":" + wRect.Top
      + ",\"width\":" + Math.Max(1, wRect.Right - wRect.Left)
      + ",\"height\":" + Math.Max(1, wRect.Bottom - wRect.Top) + "}}"
    );
    return 0;
  }

  private static int RunRestoreContext(string prevHwndRaw, int px, int py, int restoreCursorFlag, int restoreFocusFlag) {
    IntPtr prevFg = IntPtr.Zero;
    if (!string.IsNullOrEmpty(prevHwndRaw) && prevHwndRaw != "-") {
      TryParseWindowHandle(prevHwndRaw, out prevFg);
    }
    RestoreContextInternal(prevFg, true, px, py, restoreCursorFlag != 0, restoreFocusFlag != 0);
    Console.Out.WriteLine("{\"ok\":true}");
    return 0;
  }

  private static bool LooksUniformColor(Bitmap bmp) {
    int w = bmp.Width;
    int h = bmp.Height;
    if (w < 8 || h < 8) return true;
    int first = bmp.GetPixel(w / 2, h / 2).ToArgb();
    for (int gy = 1; gy <= 4; gy++) {
      int py = (h * gy) / 5;
      for (int gx = 1; gx <= 4; gx++) {
        int px = (w * gx) / 5;
        if (bmp.GetPixel(px, py).ToArgb() != first) return false;
      }
    }
    return true;
  }

  private static Bitmap CaptureWindowBitmap(IntPtr hwnd) {
    RECT rc;
    if (!GetWindowRect(hwnd, out rc)) throw new InvalidOperationException("GetWindowRect failed");
    int w = Math.Max(1, rc.Right - rc.Left);
    int h = Math.Max(1, rc.Bottom - rc.Top);

    var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
    try {
      string desktopName;
      bool captured = false;
      if (GetForegroundWindow() == hwnd && IsInteractiveDefaultDesktop(out desktopName)) {
        try {
          using (var gScreen = Graphics.FromImage(bmp)) {
            gScreen.CopyFromScreen(rc.Left, rc.Top, 0, 0, new System.Drawing.Size(w, h), CopyPixelOperation.SourceCopy);
          }
          captured = !LooksUniformColor(bmp);
        } catch {
          captured = false;
        }
      }
      if (!captured) {
        using (var g = Graphics.FromImage(bmp)) {
          IntPtr hdc = g.GetHdc();
          try {
            captured = PrintWindow(hwnd, hdc, 2);
            if (!captured) captured = PrintWindow(hwnd, hdc, 0);
          } finally {
            g.ReleaseHdc(hdc);
          }
        }
        if (!captured || LooksUniformColor(bmp)) {
          using (var g2 = Graphics.FromImage(bmp)) {
            g2.CopyFromScreen(rc.Left, rc.Top, 0, 0, new System.Drawing.Size(w, h), CopyPixelOperation.SourceCopy);
          }
        }
      }
      return bmp;
    } catch {
      bmp.Dispose();
      throw;
    }
  }

  private static string ComputeBitmapRegionSha256(Bitmap fullBmp, string cropArg, out int outW, out int outH) {
    int fullW = fullBmp.Width;
    int fullH = fullBmp.Height;
    int cropX = 0, cropY = 0, cropW = fullW, cropH = fullH;
    if (!string.IsNullOrEmpty(cropArg) && cropArg != "-") {
      string[] parts = cropArg.Split(',');
      if (parts.Length == 4) {
        cropX = Math.Max(0, Math.Min(fullW - 1, int.Parse(parts[0], CultureInfo.InvariantCulture)));
        cropY = Math.Max(0, Math.Min(fullH - 1, int.Parse(parts[1], CultureInfo.InvariantCulture)));
        cropW = Math.Max(1, Math.Min(fullW - cropX, int.Parse(parts[2], CultureInfo.InvariantCulture)));
        cropH = Math.Max(1, Math.Min(fullH - cropY, int.Parse(parts[3], CultureInfo.InvariantCulture)));
      }
    }
    outW = cropW;
    outH = cropH;
    using (var cropBmp = new Bitmap(cropW, cropH, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(cropBmp)) {
        g.CompositingMode = CompositingMode.SourceCopy;
        g.DrawImage(fullBmp, new Rectangle(0, 0, cropW, cropH), new Rectangle(cropX, cropY, cropW, cropH), GraphicsUnit.Pixel);
      }
      var bd = cropBmp.LockBits(new Rectangle(0, 0, cropW, cropH), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      try {
        int byteLen = Math.Abs(bd.Stride) * cropH;
        byte[] buf = new byte[byteLen];
        Marshal.Copy(bd.Scan0, buf, 0, byteLen);
        using (var sha = SHA256.Create()) {
          byte[] digest = sha.ComputeHash(buf);
          var hex = new StringBuilder(digest.Length * 2);
          foreach (byte b in digest) hex.AppendFormat(CultureInfo.InvariantCulture, "{0:x2}", b);
          return hex.ToString();
        }
      } finally {
        cropBmp.UnlockBits(bd);
      }
    }
  }

  private static string ComputeWindowRegionSha256(IntPtr hwnd, string cropArg) {
    using (var bmp = CaptureWindowBitmap(hwnd)) {
      int cw, ch;
      return ComputeBitmapRegionSha256(bmp, cropArg, out cw, out ch);
    }
  }

  private static void CaptureWindowToPng(IntPtr hwnd, string outPng) {
    string dir = Path.GetDirectoryName(outPng);
    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
    using (var bmp = CaptureWindowBitmap(hwnd)) {
      bmp.Save(outPng, ImageFormat.Png);
    }
  }

  private static Bitmap CaptureWindowBitmapBgOnly(IntPtr hwnd, out bool uniform) {
    RECT rc;
    if (!GetWindowRect(hwnd, out rc)) throw new InvalidOperationException("GetWindowRect failed");
    int w = Math.Max(1, rc.Right - rc.Left);
    int h = Math.Max(1, rc.Bottom - rc.Top);
    var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
    try {
      bool captured = false;
      using (var g = Graphics.FromImage(bmp)) {
        IntPtr hdc = g.GetHdc();
        try {
          captured = PrintWindow(hwnd, hdc, 2);
          if (!captured || LooksUniformColor(bmp)) {
            captured = PrintWindow(hwnd, hdc, 0);
          }
        } finally {
          g.ReleaseHdc(hdc);
        }
      }
      uniform = !captured || LooksUniformColor(bmp);
      return bmp;
    } catch {
      bmp.Dispose();
      throw;
    }
  }

  private static int RunScreenshotBg(string hwndRaw, string outPng) {
    IntPtr hwnd;
    if (!TryParseWindowHandle(hwndRaw, out hwnd)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"message\":\"Invalid window handle\"}");
      return 1;
    }
    string dir = Path.GetDirectoryName(outPng);
    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
    bool uniform;
    using (var bmp = CaptureWindowBitmapBgOnly(hwnd, out uniform)) {
      if (!uniform) bmp.Save(outPng, ImageFormat.Png);
    }
    Console.Out.WriteLine(
      "{\"ok\":true,\"path\":\"" + JsonEscape(outPng) + "\",\"uniform\":" + (uniform ? "true" : "false") + "}"
    );
    return 0;
  }

  private static int RunScreenshot(string hwndRaw, string outPng) {
    IntPtr hwnd;
    if (!TryParseWindowHandle(hwndRaw, out hwnd)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"message\":\"Invalid window handle\"}");
      return 1;
    }
    CaptureWindowToPng(hwnd, outPng);
    Console.Out.WriteLine("{\"ok\":true,\"path\":\"" + JsonEscape(outPng) + "\"}");
    return 0;
  }

  private static T WaitWinRt<T>(IAsyncOperation<T> op) {
    using (var mre = new ManualResetEventSlim(false)) {
      if (op.Status != AsyncStatus.Started) return op.GetResults();
      op.Completed = (info, status) => mre.Set();
      if (op.Status == AsyncStatus.Started) {
        if (!mre.Wait(15000)) throw new TimeoutException("WinRT async operation timed out");
      }
      return op.GetResults();
    }
  }

  private static OcrEngine CreateOcrEngine(string langArg) {
    if (!string.IsNullOrEmpty(langArg) && !string.Equals(langArg, "auto", StringComparison.OrdinalIgnoreCase)) {
      var explicitLang = new Language(langArg);
      if (OcrEngine.IsLanguageSupported(explicitLang)) return OcrEngine.TryCreateFromLanguage(explicitLang);
    }
    foreach (string preferred in new[] { "zh-Hans-CN", "zh-Hans", "zh-CN", "en-US" }) {
      try {
        var lang = new Language(preferred);
        if (OcrEngine.IsLanguageSupported(lang)) {
          var eng = OcrEngine.TryCreateFromLanguage(lang);
          if (eng != null) return eng;
        }
      } catch {}
    }
    var prof = OcrEngine.TryCreateFromUserProfileLanguages();
    if (prof != null) return prof;
    foreach (var avail in OcrEngine.AvailableRecognizerLanguages) {
      var eng = OcrEngine.TryCreateFromLanguage(avail);
      if (eng != null) return eng;
    }
    return null;
  }

  private static int RunOcr(string imagePath, string langArg, string cropArg, int scale) {
    var engine = CreateOcrEngine(langArg);
    if (engine == null) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"OCR_ENGINE_UNAVAILABLE\",\"message\":\"No Windows OCR language pack installed\"}");
      return 2;
    }
    if (scale < 1) scale = 1;
    if (scale > 4) scale = 4;

    int fullW = 0, fullH = 0;
    int cropX = 0, cropY = 0, cropW = 0, cropH = 0;
    SoftwareBitmap softwareBitmap = null;

    using (var fullBmp = new Bitmap(imagePath)) {
      fullW = fullBmp.Width;
      fullH = fullBmp.Height;
      cropW = fullW;
      cropH = fullH;

      if (!string.IsNullOrEmpty(cropArg) && cropArg != "-") {
        string[] parts = cropArg.Split(',');
        if (parts.Length == 4) {
          int cx = int.Parse(parts[0], CultureInfo.InvariantCulture);
          int cy = int.Parse(parts[1], CultureInfo.InvariantCulture);
          int cw = int.Parse(parts[2], CultureInfo.InvariantCulture);
          int ch = int.Parse(parts[3], CultureInfo.InvariantCulture);
          cropX = Math.Max(0, Math.Min(fullW - 1, cx));
          cropY = Math.Max(0, Math.Min(fullH - 1, cy));
          cropW = Math.Max(1, Math.Min(fullW - cropX, cw));
          cropH = Math.Max(1, Math.Min(fullH - cropY, ch));
        }
      }

      int targetW = cropW * scale;
      int targetH = cropH * scale;
      while (scale > 1 && (targetW > 4000 || targetH > 4000)) {
        scale -= 1;
        targetW = cropW * scale;
        targetH = cropH * scale;
      }

      byte[] bmpBytes;
      using (var workBmp = new Bitmap(targetW, targetH, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(workBmp)) {
          g.InterpolationMode = scale > 1 ? InterpolationMode.HighQualityBicubic : InterpolationMode.NearestNeighbor;
          g.PixelOffsetMode = PixelOffsetMode.HighQuality;
          g.DrawImage(fullBmp, new Rectangle(0, 0, targetW, targetH), new Rectangle(cropX, cropY, cropW, cropH), GraphicsUnit.Pixel);
        }
        using (var ms = new MemoryStream()) {
          workBmp.Save(ms, ImageFormat.Bmp);
          bmpBytes = ms.ToArray();
        }
      }

      using (var mem = new InMemoryRandomAccessStream()) {
        using (var writer = new DataWriter(mem)) {
          writer.WriteBytes(bmpBytes);
          WaitWinRt(writer.StoreAsync());
          WaitWinRt(writer.FlushAsync());
          writer.DetachStream();
        }
        mem.Seek(0);
        var decoder = WaitWinRt(BitmapDecoder.CreateAsync(mem));
        using (var rawSb = WaitWinRt(decoder.GetSoftwareBitmapAsync())) {
          softwareBitmap = SoftwareBitmap.Convert(rawSb, BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied);
        }
      }
    }

    OcrResult ocrResult;
    using (softwareBitmap) {
      ocrResult = WaitWinRt(engine.RecognizeAsync(softwareBitmap));
    }

    double invScale = 1.0 / scale;
    var linesJson = new List<string>();
    foreach (var line in ocrResult.Lines) {
      var wordsJson = new List<string>();
      double minX = double.MaxValue, minY = double.MaxValue, maxR = 0, maxB = 0;
      foreach (var word in line.Words) {
        var r = word.BoundingRect;
        double wx = cropX + r.X * invScale;
        double wy = cropY + r.Y * invScale;
        double ww = Math.Max(1.0, r.Width * invScale);
        double wh = Math.Max(1.0, r.Height * invScale);
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wx + ww > maxR) maxR = wx + ww;
        if (wy + wh > maxB) maxB = wy + wh;
        wordsJson.Add(
          "{\"text\":\"" + JsonEscape(word.Text) + "\""
          + ",\"x\":" + Math.Round(wx, 1).ToString(CultureInfo.InvariantCulture)
          + ",\"y\":" + Math.Round(wy, 1).ToString(CultureInfo.InvariantCulture)
          + ",\"width\":" + Math.Round(ww, 1).ToString(CultureInfo.InvariantCulture)
          + ",\"height\":" + Math.Round(wh, 1).ToString(CultureInfo.InvariantCulture) + "}"
        );
      }
      if (minX == double.MaxValue) { minX = cropX; minY = cropY; maxR = cropX; maxB = cropY; }
      linesJson.Add(
        "{\"rawText\":\"" + JsonEscape(line.Text) + "\""
        + ",\"x\":" + Math.Round(minX, 1).ToString(CultureInfo.InvariantCulture)
        + ",\"y\":" + Math.Round(minY, 1).ToString(CultureInfo.InvariantCulture)
        + ",\"width\":" + Math.Round(Math.Max(0.0, maxR - minX), 1).ToString(CultureInfo.InvariantCulture)
        + ",\"height\":" + Math.Round(Math.Max(0.0, maxB - minY), 1).ToString(CultureInfo.InvariantCulture)
        + ",\"words\":[" + string.Join(",", wordsJson.ToArray()) + "]}"
      );
    }

    string langUsed = engine.RecognizerLanguage != null ? engine.RecognizerLanguage.LanguageTag : "";
    Console.Out.WriteLine(
      "{\"ok\":true,\"language\":\"" + JsonEscape(langUsed) + "\""
      + ",\"imageWidth\":" + fullW.ToString(CultureInfo.InvariantCulture)
      + ",\"imageHeight\":" + fullH.ToString(CultureInfo.InvariantCulture)
      + ",\"lines\":[" + string.Join(",", linesJson.ToArray()) + "]}"
    );
    return 0;
  }

  private static int RunRegionHash(string imagePath, string cropArg) {
    using (var fullBmp = new Bitmap(imagePath)) {
      int cropW, cropH;
      string hex = ComputeBitmapRegionSha256(fullBmp, cropArg, out cropW, out cropH);
      Console.Out.WriteLine("{\"ok\":true,\"sha256\":\"" + hex + "\",\"width\":" + cropW + ",\"height\":" + cropH + "}");
    }
    return 0;
  }

  private static int ClampInt(int val, int min, int max) {
    if (val < min) return min;
    if (val > max) return max;
    return val;
  }

  private static void SendMouseMoveVirtual(int x, int y) {
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
    int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    int normX = ClampInt((int)Math.Floor(((x - vx) + 0.5) * 65536.0 / vw), 0, 65535);
    int normY = ClampInt((int)Math.Floor(((y - vy) + 0.5) * 65536.0 / vh), 0, 65535);
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dx = normX;
    arr[0].U.mi.dy = normY;
    arr[0].U.mi.mouseData = 0;
    arr[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    arr[0].U.mi.time = 0;
    arr[0].U.mi.dwExtraInfo = UIntPtr.Zero;
    uint sent = SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0) {
      SetCursorPos(x, y);
    }
  }

  private static void SendMouseButton(uint dwFlags) {
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dx = 0;
    arr[0].U.mi.dy = 0;
    arr[0].U.mi.mouseData = 0;
    arr[0].U.mi.dwFlags = dwFlags;
    arr[0].U.mi.time = 0;
    arr[0].U.mi.dwExtraInfo = UIntPtr.Zero;
    uint sent = SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0) {
      mouse_event(dwFlags, 0, 0, 0, UIntPtr.Zero);
    }
  }

  private static void SendMouseWheel(int dy) {
    INPUT[] arr = new INPUT[1];
    arr[0].type = INPUT_MOUSE;
    arr[0].U.mi.dx = 0;
    arr[0].U.mi.dy = 0;
    arr[0].U.mi.mouseData = unchecked((uint)(dy * 120));
    arr[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
    arr[0].U.mi.time = 0;
    arr[0].U.mi.dwExtraInfo = UIntPtr.Zero;
    uint sent = SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0) {
      mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(dy * 120)), UIntPtr.Zero);
    }
  }

  // moveMode: 0=fast(SendInput jump), 1=human(Bezier SendInput), 2=direct(SetCursorPos zero-move-injection)
  private static void MoveCursorHumanized(int targetX, int targetY, int moveMode) {
    if (moveMode == 2) {
      SetCursorPos(targetX, targetY);
      return;
    }
    bool humanized = moveMode == 1;
    if (!humanized) {
      SendMouseMoveVirtual(targetX, targetY);
      POINT chk;
      if (GetCursorPos(out chk) && (Math.Abs(chk.X - targetX) > 1 || Math.Abs(chk.Y - targetY) > 1)) {
        SetCursorPos(targetX, targetY);
      }
      return;
    }

    POINT start;
    if (!GetCursorPos(out start)) {
      SendMouseMoveVirtual(targetX, targetY);
      return;
    }
    double dx = targetX - start.X;
    double dy = targetY - start.Y;
    double dist = Math.Sqrt(dx * dx + dy * dy);
    if (dist <= 3.0) {
      SendMouseMoveVirtual(targetX, targetY);
      return;
    }

    double nx = -dy / dist;
    double ny = dx / dist;
    double maxArc = Math.Min(42.0, dist * 0.14);
    double sign = NextUniform() < 0.5 ? -1.0 : 1.0;
    double arc1 = sign * (0.25 + NextUniform() * 0.75) * maxArc;
    double arc2 = sign * ((NextUniform() - 0.25) * maxArc * 0.85);
    double t1 = 0.22 + NextUniform() * 0.16;
    double t2 = 0.62 + NextUniform() * 0.18;

    double c1x = start.X + dx * t1 + nx * arc1;
    double c1y = start.Y + dy * t1 + ny * arc1;
    double c2x = start.X + dx * t2 + nx * arc2;
    double c2y = start.Y + dy * t2 + ny * arc2;

    int steps = ClampInt((int)(dist / 28.0) + 8, 8, 22);
    int maxDur = Math.Min(280, Math.Max(150, (int)(dist * 0.25)));
    int totalMs = NextJitterMs(120, maxDur);
    double stepMs = (double)totalMs / steps;

    var sw = Stopwatch.StartNew();
    for (int i = 1; i <= steps; i++) {
      double u = (double)i / steps;
      double s = u * u * (3.0 - 2.0 * u); // smoothstep ease-in-out
      double inv = 1.0 - s;
      double bx = inv * inv * inv * start.X + 3.0 * inv * inv * s * c1x + 3.0 * inv * s * s * c2x + s * s * s * targetX;
      double by = inv * inv * inv * start.Y + 3.0 * inv * inv * s * c1y + 3.0 * inv * s * s * c2y + s * s * s * targetY;
      int px = (int)Math.Round(bx);
      int py = (int)Math.Round(by);
      if (i < steps) {
        px += NextGaussianOffset(1);
        py += NextGaussianOffset(1);
      } else {
        px = targetX;
        py = targetY;
      }
      SendMouseMoveVirtual(px, py);
      long due = (long)Math.Round(i * stepMs);
      int remain = (int)(due - sw.ElapsedMilliseconds);
      if (remain > 0) Thread.Sleep(remain);
    }
    POINT endChk;
    if (GetCursorPos(out endChk) && (Math.Abs(endChk.X - targetX) > 1 || Math.Abs(endChk.Y - targetY) > 1)) {
      SetCursorPos(targetX, targetY);
    }
  }

  private static bool EvaluateHumanModifierOrCapsDown(
    short lbtnState,
    short rbtnState,
    short ctrlState,
    short shiftState,
    short altState,
    short capsState
  ) {
    // Only check high-order bit (0x8000 = physically held down right now).
    // Never check low-order bit (0x0001 = Caps Lock toggle LED ON).
    return (lbtnState & 0x8000) != 0
      || (rbtnState & 0x8000) != 0
      || (ctrlState & 0x8000) != 0
      || (shiftState & 0x8000) != 0
      || (altState & 0x8000) != 0
      || (capsState & 0x8000) != 0;
  }

  private static bool ShouldTreatCapsReleaseGraceAsHuman(long nowMs, long capsReleaseGraceUntilMs) {
    return capsReleaseGraceUntilMs > 0 && nowMs < capsReleaseGraceUntilMs;
  }

  private static bool IsModifierOrButtonDown() {
    return EvaluateHumanModifierOrCapsDown(
      GetAsyncKeyState(VK_LBUTTON),
      GetAsyncKeyState(VK_RBUTTON),
      GetAsyncKeyState(VK_CONTROL),
      GetAsyncKeyState(VK_SHIFT),
      GetAsyncKeyState(VK_MENU),
      GetAsyncKeyState(VK_CAPITAL)
    );
  }

  private static uint GetIdleMs() {
    LASTINPUTINFO lii = new LASTINPUTINFO();
    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref lii)) return uint.MaxValue;
    return unchecked((uint)Environment.TickCount - lii.dwTime);
  }

  private static void WaitForHumanIdleOrThrow(int guardMs, int maxWaitMs) {
    if (guardMs <= 0) return;
    int clampedGuard = ClampInt(guardMs, 0, 10000);
    int limit = ClampInt(Math.Max(clampedGuard, maxWaitMs), clampedGuard, 10000);
    var sw = Stopwatch.StartNew();
    POINT p0;
    GetCursorPos(out p0);
    long quietStart = sw.ElapsedMilliseconds;
    bool capsWasDown = (GetAsyncKeyState(VK_CAPITAL) & 0x8000) != 0;
    long capsReleaseGraceUntilMs = 0;
    while (sw.ElapsedMilliseconds < limit) {
      long nowMs = sw.ElapsedMilliseconds;
      POINT pNow;
      GetCursorPos(out pNow);
      bool moving = Math.Abs(pNow.X - p0.X) > 6 || Math.Abs(pNow.Y - p0.Y) > 6;
      bool capsDown = (GetAsyncKeyState(VK_CAPITAL) & 0x8000) != 0;
      if (capsDown) {
        capsWasDown = true;
      } else if (capsWasDown) {
        capsWasDown = false;
        capsReleaseGraceUntilMs = nowMs + 1200;
      }
      bool capsInGrace = ShouldTreatCapsReleaseGraceAsHuman(nowMs, capsReleaseGraceUntilMs);
      bool inputDown = IsModifierOrButtonDown();
      uint idleMs = GetIdleMs();
      bool recentInput = idleMs < (uint)Math.Min(clampedGuard, 220);
      if (moving || inputDown || capsInGrace || recentInput) {
        p0 = pNow;
        quietStart = nowMs;
      } else if (nowMs - quietStart >= Math.Min(clampedGuard, 260)) {
        return;
      }
      int slice = (int)Math.Min(55, Math.Max(15, limit - sw.ElapsedMilliseconds));
      if (slice <= 0) break;
      Thread.Sleep(slice);
    }
    POINT pEnd;
    GetCursorPos(out pEnd);
    bool endMoving = Math.Abs(pEnd.X - p0.X) > 6 || Math.Abs(pEnd.Y - p0.Y) > 6;
    bool endCapsGrace = ShouldTreatCapsReleaseGraceAsHuman(sw.ElapsedMilliseconds, capsReleaseGraceUntilMs);
    if (endMoving || IsModifierOrButtonDown() || endCapsGrace) {
      throw new HumanActivityException("检测到用户正在操作键鼠或按住 Caps Lock 语音输入，已礼让中止发送");
    }
  }

  private static void PerformClickWithGuard(int x, int y, bool restoreCursor, int humanGuardMs, int settleMs, int jitterRadiusPx, int moveMode) {
    if (humanGuardMs > 0) {
      WaitForHumanIdleOrThrow(humanGuardMs, Math.Min(10000, Math.Max(humanGuardMs * 2, 1000)));
    }

    int tx = x + (jitterRadiusPx > 0 ? NextGaussianOffset(jitterRadiusPx) : 0);
    int ty = y + (jitterRadiusPx > 0 ? NextGaussianOffset(jitterRadiusPx) : 0);

    POINT saved;
    GetCursorPos(out saved);
    MoveCursorHumanized(tx, ty, moveMode);
    bool softTiming = moveMode != 0;
    Thread.Sleep(softTiming ? NextJitterMs(18, 42) : 4);
    SendMouseButton(MOUSEEVENTF_LEFTDOWN);
    Thread.Sleep(softTiming ? NextJitterMs(20, 45) : 10);
    SendMouseButton(MOUSEEVENTF_LEFTUP);
    if (settleMs > 0) Thread.Sleep(settleMs);
    if (restoreCursor) MoveCursorHumanized(saved.X, saved.Y, moveMode);
  }

  private static int RunClickRestore(int x, int y, int restore, int guardMs, int settleMs, int moveMode) {
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"DESKTOP_SANDBOX_ISOLATED\",\"message\":\"Click requires WinSta0\\\\Default\"}");
      return 1;
    }
    try {
      PerformClickWithGuard(x, y, restore != 0, Math.Max(0, guardMs), Math.Max(0, Math.Min(500, settleMs)), 0, moveMode);
    } catch (HumanActivityException hex) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"HUMAN_ACTIVITY_DETECTED\",\"dispatched\":false,\"message\":\"" + JsonEscape(hex.Message) + "\"}");
      return 1;
    }
    Console.Out.WriteLine("{\"ok\":true}");
    return 0;
  }

  private static int RunWheel(int x, int y, int dy) {
    POINT saved;
    GetCursorPos(out saved);
    MoveCursorHumanized(x, y, 2);
    Thread.Sleep(NextJitterMs(20, 45));
    SendMouseWheel(dy);
    Thread.Sleep(NextJitterMs(25, 55));
    MoveCursorHumanized(saved.X, saved.Y, 2);
    Console.Out.WriteLine("{\"ok\":true}");
    return 0;
  }

  private sealed class TrayIconItem {
    public string Surface;
    public string Name;
    public int X;
    public int Y;
    public int Width;
    public int Height;
  }

  private static bool TryInvokeElement(AutomationElement el) {
    if (el == null) return false;
    object patObj = null;
    try {
      if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) {
        var inv = patObj as InvokePattern;
        if (inv != null) { inv.Invoke(); return true; }
      }
    } catch {}
    try {
      if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj)) {
        var tog = patObj as TogglePattern;
        if (tog != null) { tog.Toggle(); return true; }
      }
    } catch {}
    return false;
  }

  private static bool IsChevronButton(string aid, string name) {
    if (!string.IsNullOrEmpty(aid) && (
      string.Equals(aid, "SystemTrayIcon", StringComparison.OrdinalIgnoreCase)
      || string.Equals(aid, "1502", StringComparison.OrdinalIgnoreCase)
      || aid.IndexOf("Chevron", StringComparison.OrdinalIgnoreCase) >= 0
      || aid.IndexOf("ShowHiddenIcons", StringComparison.OrdinalIgnoreCase) >= 0
    )) return true;
    if (!string.IsNullOrEmpty(name) && (
      name.IndexOf("隐藏的图标", StringComparison.OrdinalIgnoreCase) >= 0
      || name.IndexOf("Hidden icons", StringComparison.OrdinalIgnoreCase) >= 0
      || name.IndexOf("Chevron", StringComparison.OrdinalIgnoreCase) >= 0
    )) return true;
    return false;
  }

  private static AutomationElement FindOverflowWindowElement() {
    try {
      var cond = new OrCondition(
        new PropertyCondition(AutomationElement.ClassNameProperty, "TopLevelWindowForOverflowXamlIsland"),
        new PropertyCondition(AutomationElement.ClassNameProperty, "NotifyIconOverflowWindow")
      );
      var matches = AutomationElement.RootElement.FindAll(TreeScope.Children, cond);
      if (matches != null) {
        foreach (AutomationElement el in matches) {
          try {
            IntPtr hw = new IntPtr(el.Current.NativeWindowHandle);
            if (hw != IntPtr.Zero && (!IsWindowVisible(hw) || IsWindowCloaked(hw))) continue;
            var b = el.Current.BoundingRectangle;
            if (!b.IsEmpty && b.Width > 10 && b.Height > 10 && !el.Current.IsOffscreen) return el;
          } catch {}
        }
      }
    } catch {}
    foreach (string cls in new[] { "TopLevelWindowForOverflowXamlIsland", "NotifyIconOverflowWindow" }) {
      try {
        IntPtr hw = FindWindowW(cls, null);
        if (hw != IntPtr.Zero && IsWindowVisible(hw) && !IsWindowCloaked(hw)) {
          RECT r;
          if (GetWindowRect(hw, out r) && (r.Right - r.Left) > 10 && (r.Bottom - r.Top) > 10) {
            return AutomationElement.FromHandle(hw);
          }
        }
      } catch {}
    }
    return null;
  }

  private static void CollectTrayIcons(bool openOverflow, out List<TrayIconItem> items, out AutomationElement chevronEl) {
    items = new List<TrayIconItem>();
    chevronEl = null;
    IntPtr shellTray = FindWindowW("Shell_TrayWnd", null);
    double chevronLeftX = double.MaxValue;
    int chevCx = 0, chevCy = 0;

    if (shellTray != IntPtr.Zero) {
      try {
        var trayEl = AutomationElement.FromHandle(shellTray);
        var btns = trayEl.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
        RECT trayRect;
        int minTrayX = int.MaxValue;
        if (GetWindowRect(shellTray, out trayRect)) {
          minTrayX = trayRect.Left + (int)(Math.Max(400, trayRect.Right - trayRect.Left) * 0.45);
        }
        if (btns != null) {
          foreach (AutomationElement btn in btns) {
            try {
              var cur = btn.Current;
              var b = cur.BoundingRectangle;
              if (b.IsEmpty || b.Width < 8 || b.Height < 8 || cur.IsOffscreen) continue;
              string aid = cur.AutomationId ?? "";
              string name = (cur.Name ?? "").Trim();
              string cls = cur.ClassName ?? "";
              if (IsChevronButton(aid, name)) {
                if (chevronEl == null) {
                  chevronEl = btn;
                  chevronLeftX = b.X;
                  chevCx = (int)Math.Round(b.X + b.Width / 2.0);
                  chevCy = (int)Math.Round(b.Y + b.Height / 2.0);
                }
                continue;
              }
              if (string.IsNullOrEmpty(name)) continue;
              if (aid.StartsWith("Appid:", StringComparison.OrdinalIgnoreCase)
                || aid.StartsWith("StartButton", StringComparison.OrdinalIgnoreCase)
                || aid.StartsWith("SearchButton", StringComparison.OrdinalIgnoreCase)
                || aid.StartsWith("TaskViewButton", StringComparison.OrdinalIgnoreCase)) continue;
              bool looksTray = cls.IndexOf("SystemTray", StringComparison.OrdinalIgnoreCase) >= 0
                || cls.IndexOf("Toolbar", StringComparison.OrdinalIgnoreCase) >= 0
                || aid.IndexOf("Notify", StringComparison.OrdinalIgnoreCase) >= 0
                || (chevronLeftX < double.MaxValue ? b.X >= chevronLeftX - 40 : (b.X >= minTrayX && b.Width <= 80));
              if (!looksTray) continue;
              items.Add(new TrayIconItem {
                Surface = "promoted",
                Name = name,
                X = (int)Math.Round(b.X),
                Y = (int)Math.Round(b.Y),
                Width = (int)Math.Round(b.Width),
                Height = (int)Math.Round(b.Height),
              });
            } catch {}
          }
        }
      } catch {}
    }

    AutomationElement overflowEl = FindOverflowWindowElement();
    if (overflowEl == null && openOverflow && chevronEl != null) {
      if (TryInvokeElement(chevronEl)) {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < 450) {
          Thread.Sleep(35);
          overflowEl = FindOverflowWindowElement();
          if (overflowEl != null) { Thread.Sleep(110); break; }
        }
      }
      if (overflowEl == null && chevCx > 0 && chevCy > 0) {
        PerformClickWithGuard(chevCx, chevCy, true, 0, 12, 0, 2);
        var sw2 = Stopwatch.StartNew();
        while (sw2.ElapsedMilliseconds < 500) {
          Thread.Sleep(35);
          overflowEl = FindOverflowWindowElement();
          if (overflowEl != null) { Thread.Sleep(110); break; }
        }
      }
    }

    if (overflowEl != null) {
      try {
        var ovBtns = overflowEl.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
        if (ovBtns != null) {
          foreach (AutomationElement btn in ovBtns) {
            try {
              var cur = btn.Current;
              var b = cur.BoundingRectangle;
              if (b.IsEmpty || b.Width < 8 || b.Height < 8 || cur.IsOffscreen) continue;
              string name = (cur.Name ?? "").Trim();
              if (string.IsNullOrEmpty(name)) continue;
              items.Add(new TrayIconItem {
                Surface = "overflow",
                Name = name,
                X = (int)Math.Round(b.X),
                Y = (int)Math.Round(b.Y),
                Width = (int)Math.Round(b.Width),
                Height = (int)Math.Round(b.Height),
              });
            } catch {}
          }
        }
      } catch {}
    }
  }

  private static bool MatchesKeywords(string name, string[] includes, string[] excludes) {
    if (string.IsNullOrEmpty(name)) return false;
    foreach (string ex in excludes) {
      if (!string.IsNullOrEmpty(ex) && name.IndexOf(ex, StringComparison.OrdinalIgnoreCase) >= 0) return false;
    }
    foreach (string inc in includes) {
      if (!string.IsNullOrEmpty(inc) && name.IndexOf(inc, StringComparison.OrdinalIgnoreCase) >= 0) return true;
    }
    return false;
  }

  private static int RunTrayActivate(string includeCsv, string excludeCsv) {
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"DESKTOP_SANDBOX_ISOLATED\",\"message\":\"Tray activation requires WinSta0\\\\Default\"}");
      return 1;
    }
    var inc = new List<string>();
    foreach (string s in (includeCsv ?? "").Split(',')) {
      string t = s.Trim();
      if (!string.IsNullOrEmpty(t)) inc.Add(t);
    }
    var exc = new List<string>();
    foreach (string s in (excludeCsv ?? "").Split(',')) {
      string t = s.Trim();
      if (!string.IsNullOrEmpty(t) && t != "-") exc.Add(t);
    }
    List<TrayIconItem> items;
    AutomationElement chevronEl;
    CollectTrayIcons(false, out items, out chevronEl);
    TrayIconItem hit = null;
    foreach (var it in items) {
      if (MatchesKeywords(it.Name, inc.ToArray(), exc.ToArray())) { hit = it; break; }
    }
    if (hit == null) {
      CollectTrayIcons(true, out items, out chevronEl);
      foreach (var it in items) {
        if (MatchesKeywords(it.Name, inc.ToArray(), exc.ToArray())) { hit = it; break; }
      }
      if (hit == null && chevronEl != null) TryInvokeElement(chevronEl);
    }
    if (hit == null) {
      Console.Out.WriteLine("{\"ok\":true,\"found\":false}");
      return 0;
    }
    int cx = hit.X + hit.Width / 2;
    int cy = hit.Y + hit.Height / 2;
    PerformClickWithGuard(cx, cy, true, 0, 18, 0, 2);
    Console.Out.WriteLine("{\"ok\":true,\"found\":true,\"name\":\"" + JsonEscape(hit.Name) + "\"}");
    return 0;
  }

  private static void SetClipboardTextRetry(string text) {
    Exception lastErr = null;
    for (int i = 0; i < 6; i++) {
      try {
        Clipboard.SetText(text, TextDataFormat.UnicodeText);
        return;
      } catch (Exception ex) {
        lastErr = ex;
        Thread.Sleep(45);
      }
    }
    throw lastErr ?? new InvalidOperationException("Failed to set clipboard text");
  }

  private static void SetClipboardImageRetry(string imgPath) {
    using (var src = Image.FromFile(imgPath)) {
      using (var bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb)) {
        using (var g = Graphics.FromImage(bmp)) {
          g.CompositingMode = CompositingMode.SourceCopy;
          g.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g.DrawImage(src, new Rectangle(0, 0, src.Width, src.Height));
        }
        Exception lastErr = null;
        for (int i = 0; i < 6; i++) {
          try {
            Clipboard.SetImage(bmp);
            return;
          } catch (Exception ex) {
            lastErr = ex;
            Thread.Sleep(55);
          }
        }
        throw lastErr ?? new InvalidOperationException("Failed to set clipboard image");
      }
    }
  }

  private static void SetClipboardFileRetry(string filePath) {
    var sc = new StringCollection();
    sc.Add(filePath);
    Exception lastErr = null;
    for (int i = 0; i < 6; i++) {
      try {
        Clipboard.SetFileDropList(sc);
        return;
      } catch (Exception ex) {
        lastErr = ex;
        Thread.Sleep(55);
      }
    }
    throw lastErr ?? new InvalidOperationException("Failed to set clipboard file");
  }

  private static void ClearClipboardQuietly() {
    for (int i = 0; i < 3; i++) {
      try {
        Clipboard.Clear();
        return;
      } catch {
        Thread.Sleep(25);
      }
    }
  }

  private static void SendVkInput(ushort vk, bool keyUp) {
    uint scan = MapVirtualKeyW(vk, 0);
    INPUT[] arr = new INPUT[1];
    arr[0].type = 1; // INPUT_KEYBOARD
    arr[0].U.ki.wVk = vk;
    arr[0].U.ki.wScan = (ushort)(scan & 0xFFFF);
    arr[0].U.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
    arr[0].U.ki.time = 0;
    arr[0].U.ki.dwExtraInfo = UIntPtr.Zero;
    uint sent = SendInput(1, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0) {
      keybd_event((byte)vk, (byte)(scan & 0xFF), keyUp ? KEYEVENTF_KEYUP : 0, UIntPtr.Zero);
    }
  }

  private static void SendChord(ushort modVk, ushort keyVk, bool humanized) {
    if (modVk != 0) {
      SendVkInput(modVk, false);
      Thread.Sleep(humanized ? NextJitterMs(25, 65) : NextJitterMs(12, 22));
    }
    SendVkInput(keyVk, false);
    Thread.Sleep(humanized ? NextJitterMs(35, 85) : NextJitterMs(18, 30));
    SendVkInput(keyVk, true);
    if (modVk != 0) {
      Thread.Sleep(humanized ? NextJitterMs(22, 55) : NextJitterMs(12, 22));
      SendVkInput(modVk, true);
    }
  }

  private static void SendKeyCombo(string combo, bool humanized) {
    string norm = (combo ?? "").Trim().ToLowerInvariant();
    if (norm == "ctrl+f") { SendChord(VK_CONTROL, 0x46, humanized); return; }
    if (norm == "ctrl+a") { SendChord(VK_CONTROL, 0x41, humanized); return; }
    if (norm == "ctrl+v") { SendChord(VK_CONTROL, 0x56, humanized); return; }
    if (norm == "ctrl+return" || norm == "ctrl+enter") { SendChord(VK_CONTROL, VK_RETURN, humanized); return; }
    if (norm == "return" || norm == "enter") { SendChord(0, VK_RETURN, humanized); return; }
    if (norm == "escape" || norm == "esc") { SendChord(0, VK_ESCAPE, humanized); return; }
    if (norm == "backspace") { SendChord(0, VK_BACK, humanized); return; }
    throw new ArgumentException("Unsupported key combo: " + combo);
  }

  private static int ParseIntSafe(string s, int fallback) {
    int v;
    return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : fallback;
  }

  private static bool TryParseIntStrict(string s, out int value) {
    return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
  }

  private static string BuildBatchStatusJson(bool ok, string code, bool dispatched, int completedItems, int dispatchedIndex, int pasteVerified, int pasteTimeouts, string message) {
    return "{\"ok\":" + (ok ? "true" : "false")
      + ",\"code\":\"" + JsonEscape(code) + "\""
      + ",\"dispatched\":" + (dispatched ? "true" : "false")
      + ",\"completedItems\":" + completedItems.ToString(CultureInfo.InvariantCulture)
      + ",\"dispatchedIndex\":" + dispatchedIndex.ToString(CultureInfo.InvariantCulture)
      + ",\"pasteVerified\":" + pasteVerified.ToString(CultureInfo.InvariantCulture)
      + ",\"pasteTimeouts\":" + pasteTimeouts.ToString(CultureInfo.InvariantCulture)
      + ",\"message\":\"" + JsonEscape(message) + "\"}";
  }

  private static int RunDeliverBatch() {
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine(BuildBatchStatusJson(false, "DESKTOP_SANDBOX_ISOLATED", false, 0, -1, 0, 0, "Desktop delivery requires WinSta0\\Default"));
      return 1;
    }
    Console.InputEncoding = new UTF8Encoding(false);
    string all = Console.In.ReadToEnd();
    string[] lines = all.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
    bool dispatched = false;
    int completedItems = 0;
    int dispatchedIndex = -1;
    int currentItemIndex = -1;
    int pasteVerified = 0;
    int pasteTimeouts = 0;
    string lastCapturedHash = "";
    IntPtr savedPrevFg = IntPtr.Zero;
    POINT savedCursor = new POINT();
    bool hasSavedContext = false;
    try {
      foreach (string line in lines) {
        string[] parts = line.Split('\t');
        string op = parts[0].Trim();
        if (op == "SAVE_CONTEXT") {
          savedPrevFg = GetForegroundWindow();
          GetCursorPos(out savedCursor);
          hasSavedContext = true;
        } else if (op == "FOCUS") {
          if (parts.Length < 2) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "INVALID_ARGS", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "FOCUS missing window handle"));
            return 1;
          }
          IntPtr hwnd;
          if (!TryParseWindowHandle(parts[1], out hwnd)) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "WINDOW_NOT_FOUND", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Target window closed before focus"));
            return 1;
          }
          if (parts.Length > 2 && parts[2] != "0") {
            uint expectedPid;
            if (!uint.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out expectedPid)) {
              Console.Out.WriteLine(BuildBatchStatusJson(false, "INVALID_ARGS", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "FOCUS invalid PID"));
              return 1;
            }
            uint ownerPid = 0;
            GetWindowThreadProcessId(hwnd, out ownerPid);
            if (ownerPid != expectedPid) {
              Console.Out.WriteLine(BuildBatchStatusJson(false, "WINDOW_NOT_FOUND", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Target window PID changed before focus"));
              return 1;
            }
          }
          uint exStyle = GetWindowExStyle(hwnd);
          if ((exStyle & WS_EX_NOACTIVATE) != 0 || (exStyle & WS_EX_TRANSPARENT) != 0) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "WINDOW_NOT_ACTIVATABLE", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Target window is non-activatable"));
            return 1;
          }
          RECT fRect;
          IntPtr fPrevFg;
          POINT fPrevCursor;
          bool okFocus = FocusWindowInternal(hwnd, out fRect, out fPrevFg, out fPrevCursor);
          if (!hasSavedContext) {
            savedPrevFg = fPrevFg;
            savedCursor = fPrevCursor;
            hasSavedContext = true;
          }
          if (!okFocus) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "DESKTOP_FOCUS_FAILED", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Failed to focus target window for burst batch"));
            return 1;
          }
        } else if (op == "RESTORE_CURSOR") {
          int rx, ry;
          if (parts.Length < 3 || !TryParseIntStrict(parts[1], out rx) || !TryParseIntStrict(parts[2], out ry)) {
            throw new ArgumentException("Invalid RESTORE_CURSOR args");
          }
          SetCursorPos(rx, ry);
        } else if (op == "RESTORE_WINDOW") {
          IntPtr rw;
          if (parts.Length > 1 && TryParseWindowHandle(parts[1], out rw)) {
            RestoreContextInternal(rw, false, 0, 0, false, true);
          }
        } else if (op == "RESTORE_CONTEXT") {
          bool rcFlag = parts.Length > 1 && parts[1] == "1";
          bool rfFlag = parts.Length > 2 && parts[2] == "1";
          if (hasSavedContext) {
            RestoreContextInternal(savedPrevFg, true, savedCursor.X, savedCursor.Y, rcFlag, rfFlag);
          }
        } else if (op == "GUARD") {
          IntPtr hwnd;
          if (parts.Length < 2 || !TryParseWindowHandle(parts[1], out hwnd)) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "WINDOW_NOT_FOUND", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Target window closed mid-batch"));
            return 1;
          }
          if (GetForegroundWindow() != hwnd) {
            Console.Out.WriteLine(BuildBatchStatusJson(false, "FOREGROUND_LOST", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, "Target chat window lost foreground focus before step"));
            return 1;
          }
        } else if (op == "HUMAN_GUARD") {
          int guardMs = parts.Length > 1 ? ParseIntSafe(parts[1], 350) : 350;
          WaitForHumanIdleOrThrow(guardMs, Math.Min(10000, Math.Max(guardMs * 3, 1200)));
        } else if (op == "ITEM_BEGIN") {
          currentItemIndex = parts.Length > 1 ? ParseIntSafe(parts[1], currentItemIndex + 1) : (currentItemIndex + 1);
        } else if (op == "ITEM_DISPATCHED") {
          int idx = parts.Length > 1 ? ParseIntSafe(parts[1], currentItemIndex) : currentItemIndex;
          dispatched = true;
          if (idx > dispatchedIndex) dispatchedIndex = idx;
        } else if (op == "ITEM_DONE") {
          int idx = parts.Length > 1 ? ParseIntSafe(parts[1], currentItemIndex) : currentItemIndex;
          if (idx + 1 > completedItems) completedItems = idx + 1;
        } else if (op == "CLICK") {
          int cx, cy;
          if (parts.Length < 3 || !TryParseIntStrict(parts[1], out cx) || !TryParseIntStrict(parts[2], out cy)) {
            throw new ArgumentException("Invalid CLICK args");
          }
          bool restore = parts.Length > 3 && parts[3] == "1";
          int guardMs = parts.Length > 4 ? ParseIntSafe(parts[4], 0) : 0;
          int settleMs = parts.Length > 5 ? ParseIntSafe(parts[5], 18) : 18;
          PerformClickWithGuard(cx, cy, restore, guardMs, settleMs, 0, 2);
        } else if (op == "CLICK_HUMAN") {
          int cx, cy;
          if (parts.Length < 3 || !TryParseIntStrict(parts[1], out cx) || !TryParseIntStrict(parts[2], out cy)) {
            throw new ArgumentException("Invalid CLICK_HUMAN args");
          }
          bool restore = parts.Length > 3 && parts[3] == "1";
          int guardMs = parts.Length > 4 ? ParseIntSafe(parts[4], 0) : 0;
          int settleMs = parts.Length > 5 ? ParseIntSafe(parts[5], 24) : 24;
          int jitterPx = parts.Length > 6 ? ParseIntSafe(parts[6], 6) : 6;
          int moveMode = 1;
          if (parts.Length > 7) {
            if (parts[7] == "0") moveMode = 0;
            else if (parts[7] == "2") moveMode = 2;
            else moveMode = 1;
          }
          PerformClickWithGuard(cx, cy, restore, guardMs, settleMs, jitterPx, moveMode);
        } else if (op == "CLIP_TEXT_B64") {
          if (parts.Length < 2) throw new ArgumentException("CLIP_TEXT_B64 missing payload");
          byte[] bytes = Convert.FromBase64String(parts[1]);
          string text = Encoding.UTF8.GetString(bytes);
          SetClipboardTextRetry(text);
        } else if (op == "CLIP_IMAGE") {
          if (parts.Length < 2) throw new ArgumentException("CLIP_IMAGE missing path");
          SetClipboardImageRetry(parts[1]);
        } else if (op == "CLIP_FILE") {
          if (parts.Length < 2) throw new ArgumentException("CLIP_FILE missing path");
          SetClipboardFileRetry(parts[1]);
        } else if (op == "MARK_DISPATCH") {
          dispatched = true;
          if (currentItemIndex > dispatchedIndex) dispatchedIndex = currentItemIndex;
        } else if (op == "KEY") {
          if (parts.Length < 2) throw new ArgumentException("KEY missing combo");
          string combo = parts[1].Trim().ToLowerInvariant();
          if ((combo == "ctrl+v" || combo == "return" || combo == "enter" || combo == "ctrl+return" || combo == "ctrl+enter") && IsModifierOrButtonDown()) {
            throw new HumanActivityException("按键前检测到用户按住键鼠或 Caps Lock，已安全中止");
          }
          SendKeyCombo(parts[1], true);
        } else if (op == "KEY_HUMAN") {
          if (parts.Length < 2) throw new ArgumentException("KEY_HUMAN missing combo");
          string combo = parts[1].Trim().ToLowerInvariant();
          if ((combo == "ctrl+v" || combo == "return" || combo == "enter" || combo == "ctrl+return" || combo == "ctrl+enter") && IsModifierOrButtonDown()) {
            throw new HumanActivityException("按键前检测到用户按住键鼠或 Caps Lock，已安全中止");
          }
          bool humanized = parts.Length <= 2 || parts[2] != "0";
          SendKeyCombo(parts[1], humanized);
        } else if (op == "WAIT") {
          int ms = parts.Length > 1 ? ParseIntSafe(parts[1], 0) : 0;
          if (ms > 0) Thread.Sleep(Math.Min(10000, ms));
        } else if (op == "WAIT_JITTER") {
          int minMs = parts.Length > 1 ? ParseIntSafe(parts[1], 0) : 0;
          int maxMs = parts.Length > 2 ? ParseIntSafe(parts[2], minMs) : minMs;
          int sleepMs = NextJitterMs(Math.Max(0, minMs), Math.Min(10000, Math.Max(minMs, maxMs)));
          if (sleepMs > 0) Thread.Sleep(sleepMs);
        } else if (op == "CAPTURE_HASH") {
          IntPtr hwnd;
          if (parts.Length < 2 || !TryParseWindowHandle(parts[1], out hwnd)) throw new InvalidOperationException("Invalid window handle for CAPTURE_HASH");
          string crop = parts.Length > 2 ? parts[2] : "-";
          lastCapturedHash = ComputeWindowRegionSha256(hwnd, crop);
        } else if (op == "WAIT_HASH_CHANGE") {
          IntPtr hwnd;
          if (parts.Length < 2 || !TryParseWindowHandle(parts[1], out hwnd)) throw new InvalidOperationException("Invalid window handle for WAIT_HASH_CHANGE");
          string crop = parts.Length > 2 ? parts[2] : "-";
          int minWaitMs = parts.Length > 3 ? Math.Max(0, ParseIntSafe(parts[3], 180)) : 180;
          int maxWaitMs = parts.Length > 4 ? Math.Min(10000, Math.Max(minWaitMs, ParseIntSafe(parts[4], 1800))) : 1800;
          if (minWaitMs > 0) Thread.Sleep(minWaitMs);
          if (!string.IsNullOrEmpty(lastCapturedHash)) {
            bool changed = false;
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < Math.Max(0, maxWaitMs - minWaitMs)) {
              string curHash = "";
              try { curHash = ComputeWindowRegionSha256(hwnd, crop); } catch { break; }
              if (!string.IsNullOrEmpty(curHash) && curHash != lastCapturedHash) {
                lastCapturedHash = curHash;
                changed = true;
                break;
              }
              Thread.Sleep(60);
            }
            if (changed) pasteVerified += 1;
            else pasteTimeouts += 1;
          }
        } else if (op == "SHOT") {
          IntPtr hwnd;
          if (parts.Length < 3 || !TryParseWindowHandle(parts[1], out hwnd)) throw new InvalidOperationException("Invalid window handle for SHOT");
          CaptureWindowToPng(hwnd, parts[2]);
        } else if (op == "CLIP_CLEAR") {
          ClearClipboardQuietly();
        } else {
          throw new ArgumentException("Unknown batch opcode: " + op);
        }
      }
      Console.Out.WriteLine(
        "{\"ok\":true,\"steps\":" + lines.Length.ToString(CultureInfo.InvariantCulture)
        + ",\"dispatched\":" + (dispatched ? "true" : "false")
        + ",\"completedItems\":" + completedItems.ToString(CultureInfo.InvariantCulture)
        + ",\"dispatchedIndex\":" + dispatchedIndex.ToString(CultureInfo.InvariantCulture)
        + ",\"pasteVerified\":" + pasteVerified.ToString(CultureInfo.InvariantCulture)
        + ",\"pasteTimeouts\":" + pasteTimeouts.ToString(CultureInfo.InvariantCulture)
        + "}"
      );
      return 0;
    } catch (HumanActivityException hex) {
      Console.Out.WriteLine(BuildBatchStatusJson(false, "HUMAN_ACTIVITY_DETECTED", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, hex.Message));
      return 1;
    } catch (Exception ex) {
      Console.Out.WriteLine(BuildBatchStatusJson(false, "DELIVER_BATCH_FAILED", dispatched, completedItems, dispatchedIndex, pasteVerified, pasteTimeouts, ex.Message));
      return 1;
    } finally {
      ClearClipboardQuietly();
    }
  }

  private static int RunSelfTest() {
    int passed = 0;
    // Caps Lock physical-hold voice-input guard (high-order bit 0x8000 only; toggle LED 0x0001 must NOT trigger) & post-release grace window
    if (EvaluateHumanModifierOrCapsDown(0, 0, 0, 0, 0, 0)) return 1;
    if (EvaluateHumanModifierOrCapsDown(0, 0, 0, 0, 0, 0x0001)) return 1;
    if (!EvaluateHumanModifierOrCapsDown(0, 0, 0, 0, 0, unchecked((short)0x8000))) return 1;
    if (!EvaluateHumanModifierOrCapsDown(0, 0, 0, 0, 0, unchecked((short)0x8001))) return 1;
    if (!EvaluateHumanModifierOrCapsDown(0, 0, unchecked((short)0x8000), 0, 0, 0)) return 1;
    if (!ShouldTreatCapsReleaseGraceAsHuman(1000, 2200)) return 1;
    if (ShouldTreatCapsReleaseGraceAsHuman(2200, 2200) || ShouldTreatCapsReleaseGraceAsHuman(1000, 0)) return 1;
    passed += 7;
    Console.Out.WriteLine("{\"ok\":true,\"passed\":" + passed.ToString(CultureInfo.InvariantCulture) + "}");
    return 0;
  }

  [STAThread]
  public static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    s_dpiAwareness = EnablePerMonitorDpiAwareness();
    if (args.Length == 0) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"Subcommand required\"}");
      return 1;
    }
    try {
      string sub = args[0];
      if (sub == "self-test") return RunSelfTest();
      if (sub == "env") return RunEnv();
      if (sub == "list-windows") return RunListWindows(args.Length >= 2 ? args[1] : "");
      if (sub == "focus") return RunFocus(args[1], args.Length >= 3 ? args[2] : "0");
      if (sub == "restore-context") return RunRestoreContext(args[1], ParseIntSafe(args[2], 0), ParseIntSafe(args[3], 0), args.Length >= 5 ? ParseIntSafe(args[4], 1) : 1, args.Length >= 6 ? ParseIntSafe(args[5], 1) : 1);
      if (sub == "screenshot") return RunScreenshot(args[1], args[2]);
      if (sub == "screenshot-bg") return RunScreenshotBg(args[1], args[2]);
      if (sub == "ocr") return RunOcr(args[1], args.Length >= 3 ? args[2] : "auto", args.Length >= 4 ? args[3] : "-", args.Length >= 5 ? ParseIntSafe(args[4], 2) : 2);
      if (sub == "region-hash") return RunRegionHash(args[1], args.Length >= 3 ? args[2] : "-");
      if (sub == "click-restore") return RunClickRestore(ParseIntSafe(args[1], 0), ParseIntSafe(args[2], 0), args.Length >= 4 ? ParseIntSafe(args[3], 1) : 1, args.Length >= 5 ? ParseIntSafe(args[4], 0) : 0, args.Length >= 6 ? ParseIntSafe(args[5], 18) : 18, args.Length >= 7 ? ParseIntSafe(args[6], 2) : 2);
      if (sub == "wheel") return RunWheel(ParseIntSafe(args[1], 0), ParseIntSafe(args[2], 0), ParseIntSafe(args[3], 0));
      if (sub == "tray-activate") return RunTrayActivate(args[1], args.Length >= 3 ? args[2] : "-");
      if (sub == "deliver-batch") return RunDeliverBatch();
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"Unknown subcommand: " + JsonEscape(sub) + "\"}");
      return 1;
    } catch (Exception ex) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"HELPER_ERROR\",\"message\":\"" + JsonEscape(ex.Message) + "\"}");
      return 1;
    }
  }
}
`

let cachedHelperExe: string | null = null

export function findDotNetCsc(): string | null {
  if (process.platform !== 'win32') return null
  const windir = process.env.WINDIR || 'C:\\Windows'
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

function nativeHelperBinDir(): string {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.agent-wechat-flow')
  return join(base, 'agent-wechat-flow', 'bin')
}

export function ensureNativeDesktopHelper(): string {
  if (process.platform !== 'win32') {
    throw new Error('内置桌面发送引擎仅支持 Windows')
  }
  if (cachedHelperExe && existsSync(cachedHelperExe)) return cachedHelperExe

  const hash = createHash('sha256').update(CSHARP_HELPER_SOURCE).digest('hex').slice(0, 12)
  const dir = nativeHelperBinDir()
  mkdirSync(dir, { recursive: true })
  const targetExe = join(dir, `im-desktop-helper-${hash}.exe`)
  if (existsSync(targetExe)) {
    cachedHelperExe = targetExe
    return targetExe
  }

  const csc = findDotNetCsc()
  if (!csc) {
    throw new Error('未找到 Windows .NET Framework 4.0 csc.exe')
  }
  const fwDir = dirname(csc)
  const windir = process.env.WINDIR || 'C:\\Windows'
  const winmdDir = join(windir, 'System32', 'WinMetadata')

  const facadeNames = [
    'System.Runtime.dll',
    'System.Runtime.InteropServices.WindowsRuntime.dll',
    'System.Threading.Tasks.dll',
    'System.IO.dll',
    'System.ObjectModel.dll',
    'System.Collections.dll',
    'System.Globalization.dll',
  ]
  const facadeDlls = facadeNames
    .map((n) => {
      const p1 = join(fwDir, n)
      if (existsSync(p1)) return p1
      const p2 = join(fwDir, 'Facades', n)
      return existsSync(p2) ? p2 : ''
    })
    .filter(Boolean)

  const wpfRefs = ['UIAutomationClient.dll', 'UIAutomationTypes.dll', 'WindowsBase.dll']
    .map((n) => join(fwDir, 'WPF', n))
    .filter((p) => existsSync(p))

  const refs = [
    'System.Drawing.dll',
    'System.Windows.Forms.dll',
    ...wpfRefs,
    join(fwDir, 'System.Runtime.WindowsRuntime.dll'),
    ...facadeDlls,
    join(winmdDir, 'Windows.Foundation.winmd'),
    join(winmdDir, 'Windows.Storage.winmd'),
    join(winmdDir, 'Windows.Graphics.winmd'),
    join(winmdDir, 'Windows.Media.winmd'),
    join(winmdDir, 'Windows.Globalization.winmd'),
  ].filter((r) => !/^[A-Za-z]:\\/.test(r) || existsSync(r))

  const suffix = `${process.pid}-${Date.now()}`
  const tempCs = join(dir, `im-desktop-helper-${hash}-${suffix}.cs`)
  const tempExe = join(dir, `im-desktop-helper-${hash}-${suffix}.exe`)
  writeFileSync(tempCs, CSHARP_HELPER_SOURCE, 'utf8')
  try {
    const cscArgs = [
      '/nologo',
      '/optimize+',
      '/target:exe',
      `/out:${tempExe}`,
      ...refs.map((r) => `/r:${r}`),
      tempCs,
    ]
    execFileSync(csc, cscArgs, {
      encoding: 'utf8',
      timeout: 25_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (existsSync(tempExe)) {
      if (!existsSync(targetExe)) {
        try {
          renameSync(tempExe, targetExe)
        } catch {
          if (!existsSync(targetExe)) copyFileSync(tempExe, targetExe)
        }
      }
      removeFileQuietly(tempExe)
    }
    if (!existsSync(targetExe)) {
      throw new Error('csc.exe 未生成目标辅助程序')
    }
    cachedHelperExe = targetExe
    return targetExe
  } catch (err: any) {
    const detail = String(err?.stdout || err?.stderr || err?.message || err).trim().slice(0, 360)
    throw new Error(`编译内置 Windows 桌面辅助程序失败: ${detail}`)
  } finally {
    removeFileQuietly(tempCs)
    removeFileQuietly(tempExe)
  }
}

async function runHelper(args: string[], opts: { stdinText?: string; timeoutMs?: number } = {}): Promise<any> {
  const dir = nativeHelperBinDir()
  let exe: string
  if (cachedHelperExe && existsSync(cachedHelperExe)) {
    exe = cachedHelperExe
  } else {
    const lock = await acquireStateLock(join(dir, 'desktop-helper.compile.lock'), {
      waitMs: 30_000,
      staleMs: 60_000,
      pollIntervalMs: 50,
    })
    try {
      exe = ensureNativeDesktopHelper()
    } finally {
      lock.release()
    }
  }
  const timeoutMs = opts.timeoutMs ?? 20_000
  if (opts.stdinText !== undefined) {
    const out = execFileSync(exe, args, {
      input: opts.stdinText,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    })
    const line = String(out || '').trim().split(/\r?\n/).pop() || '{}'
    return JSON.parse(line)
  }
  const { stdout } = await execFileAsync(exe, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  })
  const line = String(stdout || '').trim().split(/\r?\n/).pop() || '{}'
  return JSON.parse(line)
}

export type DesktopPacingMode = 'human' | 'direct' | 'fast'
export const DEFAULT_HUMAN_GUARD_MS = 250

export interface DesktopTimingProfile {
  searchAfterFocusMs: [number, number]
  searchBetweenKeysMs: [number, number]
  searchDropdownWaitMs: [number, number]
  afterSidebarClickMs: [number, number]
  afterDropdownClickMs: [number, number]
  afterEnterMs: [number, number]
  textPasteToSubmitMs: [number, number]
  betweenTextItemsMs: [number, number]
  mediaPasteWatchMinMs: number
  mediaPasteWatchMaxMs: number
  mediaPasteToSubmitMs: [number, number]
  betweenMediaItemsMs: [number, number]
  lastTextSettleMs: Record<'wechat' | 'wecom', [number, number]>
  lastMediaSettleMs: [number, number]
}

// Cohesive burst timing profiles: minimize foreground occupation window to avoid fighting human input.
export const DESKTOP_TIMING_PROFILES: Record<DesktopPacingMode, DesktopTimingProfile> = {
  direct: {
    searchAfterFocusMs: [45, 85],
    searchBetweenKeysMs: [30, 55],
    searchDropdownWaitMs: [320, 480],
    afterSidebarClickMs: [180, 260],
    afterDropdownClickMs: [200, 300],
    afterEnterMs: [240, 340],
    textPasteToSubmitMs: [140, 240],
    betweenTextItemsMs: [280, 480],
    mediaPasteWatchMinMs: 100,
    mediaPasteWatchMaxMs: 1500,
    mediaPasteToSubmitMs: [160, 280],
    betweenMediaItemsMs: [420, 680],
    lastTextSettleMs: { wecom: [300, 450], wechat: [200, 320] },
    lastMediaSettleMs: [260, 420],
  },
  human: {
    searchAfterFocusMs: [45, 85],
    searchBetweenKeysMs: [30, 55],
    searchDropdownWaitMs: [320, 480],
    afterSidebarClickMs: [180, 260],
    afterDropdownClickMs: [200, 300],
    afterEnterMs: [240, 340],
    textPasteToSubmitMs: [140, 240],
    betweenTextItemsMs: [280, 480],
    mediaPasteWatchMinMs: 100,
    mediaPasteWatchMaxMs: 1500,
    mediaPasteToSubmitMs: [160, 280],
    betweenMediaItemsMs: [420, 680],
    lastTextSettleMs: { wecom: [300, 450], wechat: [200, 320] },
    lastMediaSettleMs: [260, 420],
  },
  fast: {
    searchAfterFocusMs: [30, 55],
    searchBetweenKeysMs: [20, 40],
    searchDropdownWaitMs: [260, 380],
    afterSidebarClickMs: [140, 210],
    afterDropdownClickMs: [160, 240],
    afterEnterMs: [200, 280],
    textPasteToSubmitMs: [60, 100],
    betweenTextItemsMs: [140, 220],
    mediaPasteWatchMinMs: 80,
    mediaPasteWatchMaxMs: 1200,
    mediaPasteToSubmitMs: [100, 180],
    betweenMediaItemsMs: [220, 340],
    lastTextSettleMs: { wecom: [240, 360], wechat: [160, 260] },
    lastMediaSettleMs: [200, 320],
  },
}

export function defaultPacingForSource(source: 'wechat' | 'wecom'): DesktopPacingMode {
  return source === 'wecom' ? 'direct' : 'human'
}

export async function runNativeDesktopEnv(): Promise<{
  ok: boolean
  sessionId?: number
  isInteractiveDefaultDesktop?: boolean
  dpiAwareness?: string
  ocrLanguages?: string[]
  error?: string
}> {
  try {
    return await runHelper(['env'], { timeoutMs: 8000 })
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) }
  }
}

const CJK_SPACE_RE = /([\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef])\s+(?=[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef])/g

const OCR_RADICAL_FOLDS: ReadonlyArray<[string, string]> = [
  ['亻制专', '件传'],
  ['文制专', '文件传'],
  ['且力', '助'],
  ['亻牛', '件'],
  ['亻专', '传'],
  ['亻尔', '你'],
  ['亻门', '们'],
  ['亻立', '位'],
  ['亻生', '住'],
  ['亻言', '信'],
  ['讠殳', '设'],
  ['讠十', '计'],
  ['讠兑', '说'],
  ['讠青', '请'],
  ['扌丁', '打'],
  ['扌立', '拉'],
  ['纟合', '给'],
  ['纟发', '发'],
]

export function normalizeOcrText(raw: string): string {
  if (typeof raw !== 'string') return ''
  let prev = raw.trim()
  for (let i = 0; i < 3; i++) {
    const next = prev.replace(CJK_SPACE_RE, '$1')
    if (next === prev) break
    prev = next
  }
  return prev.replace(/\s+/g, ' ').trim()
}

export function canonicalOcrKey(raw: string): string {
  let out = normalizeOcrText(raw).replace(/\s+/g, '').toLowerCase()
  for (const [a, b] of OCR_RADICAL_FOLDS) {
    if (out.includes(a)) out = out.split(a).join(b)
  }
  return out
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = new Array<number>(b.length + 1)
  const curr = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]
  }
  return prev[b.length]
}

export function isStrictHeaderLineMatch(lineText: string, sessionName: string): boolean {
  const rawLines = String(lineText || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (rawLines.length > 1) {
    return rawLines.some((part) => isStrictHeaderLineMatch(part, sessionName))
  }
  const foldPunct = (s: string) => s.replace(/[·•‧・—–−]/g, '-')
  const normLine = normalizeOcrText(rawLines[0] || lineText || '')
  const normNeedle = normalizeOcrText(sessionName || '')
  const needleCanon = canonicalOcrKey(normNeedle)
  if (!needleCanon) return false
  if (normLine === normNeedle) return true
  if (normLine.startsWith(normNeedle)) {
    const ch = normLine[normNeedle.length]
    if (!ch || /[\s(（\[【\-—|·•:：@0-9]/.test(ch)) return true
  }
  const needleFolded = foldPunct(needleCanon)
  // Strip trailing member count and WXWork badge suffixes (内部/外部/全员/部门/企业/ellipsis)
  const stem = normLine
    .replace(/(?:\s*[(（\[【]\s*\d+\s*[)）\]】]|\s*(?:内部|外部|全员|部门|企业|···|\.\.\.))+$/g, '')
    .trim()
  const stemCanon = canonicalOcrKey(stem)
  const stemFolded = foldPunct(stemCanon)
  if (stemFolded === needleFolded) return true
  if (stemFolded.startsWith(needleFolded)) {
    const ch = stemFolded[needleFolded.length]
    if (!ch || /[(（\[【\-—|·•:：@0-9]/.test(ch)) return true
  }
  if (
    needleFolded.length >= 4 &&
    needleFolded.length <= 8 &&
    stemFolded.length === needleFolded.length &&
    stemFolded[0] === needleFolded[0] &&
    levenshtein(stemFolded, needleFolded) <= 1
  ) {
    return true
  }
  if (
    needleFolded.length >= 9 &&
    Math.abs(stemFolded.length - needleFolded.length) <= 1 &&
    stemFolded[0] === needleFolded[0] &&
    levenshtein(stemFolded, needleFolded) <= Math.min(2, Math.floor(needleFolded.length * 0.2))
  ) {
    return true
  }
  return false
}

export type RiskControlSignalCode =
  | 'RISK_CONTROL_RATE_LIMIT'
  | 'RISK_CONTROL_VERIFY'
  | 'SESSION_LOGGED_OUT'

const RISK_SIGNAL_RULES: ReadonlyArray<{ code: RiskControlSignalCode; pattern: RegExp }> = [
  { code: 'RISK_CONTROL_RATE_LIMIT', pattern: /(操作过于频繁|操作频繁|发送过于频繁|请稍后再试)/ },
  {
    code: 'RISK_CONTROL_VERIFY',
    pattern: /(当前设备环境异常|设备环境异常|登录环境异常|手机企业微信扫码|扫码进行安全验证|安全验证|滑块验证|拖动下方滑块|账号存在异常|账号异常|临时限制|暂停使用)/,
  },
  { code: 'SESSION_LOGGED_OUT', pattern: /(已退出登录|登录已失效|重新扫码登录|请重新登录|限制登录)/ },
]

export function detectRiskControlSignal(text: string): {
  triggered: boolean
  keyword?: string
  code?: RiskControlSignalCode
} {
  const norm = normalizeOcrText(text || '')
  if (!norm) return { triggered: false }
  const compact = norm.replace(/\s+/g, '')
  for (const rule of RISK_SIGNAL_RULES) {
    const m = norm.match(rule.pattern) || compact.match(rule.pattern)
    if (m) {
      return { triggered: true, keyword: m[1], code: rule.code }
    }
  }
  return { triggered: false }
}

export function shouldRunFullWindowRiskScan(ctx: {
  headerText: string
  navMatched?: boolean
  sidebarLineCount?: number
  visualUnchanged?: boolean
}): boolean {
  if (!normalizeOcrText(ctx.headerText || '')) return true
  if (ctx.navMatched === false) return true
  if (typeof ctx.sidebarLineCount === 'number' && ctx.sidebarLineCount < 3) return true
  if (ctx.visualUnchanged === true) return true
  return false
}

const SIDEBAR_TRAILING_NOISE_RE = /(?:\s*(?:\d{1,2}:\d{2}|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}月\d{1,2}日|\d{1,2}\/\d{1,2}|[(（\[【]\s*\d+\s*[)）\]】]|内部|外部|全员|部门|企业|…|\.{2,}|···|[，,。.、；;“”"'`~]))+$/g
const SIDEBAR_LEADING_ICON_RE = /^[0Oo•·‧・\-_|\\/\[\]]+\s*/
const GROUP_MULTI_MEMBER_PREFIX_RE = /[、,，+]/

function stripSidebarRowNoise(raw: string): string {
  let s = normalizeOcrText(raw || '')
  s = s.replace(SIDEBAR_LEADING_ICON_RE, '').trim()
  s = s.replace(SIDEBAR_TRAILING_NOISE_RE, '').trim()
  return s
}

function bestSlidingWindowDistance(haystack: string, needle: string, maxDist: number): { dist: number; start: number; end: number } | null {
  if (maxDist <= 0 || needle.length < 4 || !haystack) return null
  const foldPunct = (s: string) => s.replace(/[·•‧・—–−]/g, '-')
  const h = foldPunct(haystack)
  const n = foldPunct(needle)
  let best: { dist: number; start: number; end: number } | null = null
  const minWin = Math.max(1, n.length - 1)
  const maxWin = Math.min(h.length, n.length + 1)
  for (let start = 0; start < h.length; start++) {
    // Anchor on matching first character or allow single-char prefix replacement only when length >= 9
    if (h[start] !== n[0] && n.length < 9) continue
    for (let len = minWin; len <= maxWin; len++) {
      const end = start + len
      if (end > h.length) break
      const sub = h.slice(start, end)
      if (sub[0] !== n[0] && Math.abs(len - n.length) > 0) continue
      const d = levenshtein(sub, n)
      if (d <= maxDist) {
        if (!best || d < best.dist || (d === best.dist && start < best.start)) {
          best = { dist: d, start, end }
          if (d === 0) return best
        }
      }
    }
  }
  return best
}

interface OcrWord {
  text: string
  x: number
  y: number
  width: number
  height: number
}

interface OcrLine {
  rawText: string
  x: number
  y: number
  width: number
  height: number
  words: OcrWord[]
}

export interface OcrMatchHit {
  lineText: string
  matchedText: string
  distance: number
  imageRect: { x: number; y: number; width: number; height: number }
  center: { x: number; y: number }
  engine?: 'winrt' | 'rapidocr'
  matchKind?: 'exact' | 'truncated_prefix' | 'substring' | 'fuzzy'
  section?: 'dm' | 'group' | 'unknown'
}

/** Short-query comparison key: NFKC + lowercase + letters/digits/CJK only. */
export function shortQueryCompareKey(raw: string): string {
  return String(raw || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

const BLOCKED_SINGLE_CHAR_GLITCH_RE = /[0-9０-９一二三四五六七八九十百千万零〇甲乙丙丁戊己庚辛壬癸_\-—–·•‧・/\\|.,，。:：;；()（）\[\]【】]/u
const WECOM_BADGE_SUFFIX_RE = /(?:\s*[(（\[【]\s*\d+\s*[)）\]】]|\s*(?:内部|外部|全员|部门|企业|···|\.\.\.))+$/g

function foldDropdownKey(raw: string): string {
  const stem = normalizeOcrText(raw || '').replace(WECOM_BADGE_SUFFIX_RE, '').trim()
  return canonicalOcrKey(stem).replace(/[·•‧・—–−]/g, '-')
}

function isReliableShortQueryPrefix(text: string): boolean {
  if (!/^[A-Za-z0-9\u4e00-\u9fff]+$/.test(text)) return false
  if (/^\d+$/.test(text)) return false
  if (/\d[年月日号]|\d{6,}|(?:^|\D)(?:19|20)\d{2}(?:\D|$)/.test(text)) return false
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length
  const latin = (text.match(/[A-Za-z]/g) || []).length
  if (cjk < 2 && latin < 3) return false
  if (detectRiskControlSignal(text).triggered) return false
  return true
}

export interface ShortQueryCatalogInput {
  sessionName: string
  isGroup: boolean
  catalogComplete: boolean
  catalogUnique?: boolean
  catalogTruncated?: boolean
  rivalNames: string[]
}

/**
 * Derive a short contiguous distinguishing substring (4..10 chars) for long group search input
 * when a complete, verified, unique catalog is available. Returns null whenever collision safety
 * cannot be proven (caller falls back to full sessionName).
 */
export function deriveWecomGroupShortQuery(opts: ShortQueryCatalogInput): string | null {
  const primary = String(opts.sessionName || '').trim()
  if (!primary || !opts.isGroup || !opts.catalogComplete) return null
  if (opts.catalogUnique === false || opts.catalogTruncated === true) return null
  const primaryKey = shortQueryCompareKey(primary)
  if (!primaryKey || /^\p{N}+$/u.test(primaryKey)) return null
  if (!Array.isArray(opts.rivalNames) || opts.rivalNames.length === 0) return null

  const rivals: string[] = []
  for (const name of opts.rivalNames) {
    const trimmed = String(name || '').trim()
    if (!trimmed) return null
    const rk = shortQueryCompareKey(trimmed)
    if (!rk) continue
    if (rk === primaryKey) return null
    rivals.push(rk)
  }
  if (rivals.length === 0) return null

  const validLen = Array.from(primaryKey).length
  const hasPunct = /[^\p{L}\p{N}\s]/u.test(primary)
  if (!(validLen >= 9 || (validLen >= 6 && hasPunct))) return null

  const primaryLen = Array.from(primary).length
  for (const seg of primary.match(/[\p{L}\p{N}]+/gu) || []) {
    const chars = Array.from(seg)
    for (let len = 4; len <= Math.min(10, chars.length); len++) {
      const cand = chars.slice(0, len).join('')
      if (len >= primaryLen || !isReliableShortQueryPrefix(cand)) continue
      const key = shortQueryCompareKey(cand)
      if (!key || key.length >= primaryKey.length || !primaryKey.includes(key)) continue
      if (rivals.some((rk) => rk.includes(key))) continue
      return cand
    }
  }
  return null
}

/**
 * Only retry full-name search after a short-query miss when zero candidates were clicked,
 * zero candidates matched, no risk signal fired, and no terminal conflict occurred.
 */
export function canRetryFullNameAfterShortQuery(outcome: {
  matched?: boolean
  clicked?: boolean
  candidateCount?: number
  riskSignal?: boolean
  terminalReason?: string
}): boolean {
  return (
    !outcome.matched &&
    !outcome.clicked &&
    (outcome.candidateCount ?? 0) === 0 &&
    !outcome.riskSignal &&
    !outcome.terminalReason
  )
}

export interface DropdownMergeOptions {
  targetName: string
  chatKind?: 'dm' | 'group' | 'unknown'
  catalogComplete?: boolean
  catalogUnique?: boolean
  rivalNames?: string[]
  strictExactGroupOnly?: boolean
}

/**
 * Guarded single-character OCR glitch compatibility between two OCR engines on the same dropdown row.
 * Accepts ONLY one exact (distance=0) + one fuzzy (distance=1) reading when section matches, the
 * differing character is not a digit/ordinal/separator, and no rival in the complete catalog collides
 * directly or positionally with the fuzzy reading. Always navigation-only (never authorizes submit).
 */
export function isCompatibleExactPlusSingleCharGlitch(
  a: OcrMatchHit,
  b: OcrMatchHit,
  opts: DropdownMergeOptions,
): boolean {
  if (opts.strictExactGroupOnly) return false
  const aExact = a.matchKind === 'exact' && a.distance === 0
  const bExact = b.matchKind === 'exact' && b.distance === 0
  const aFuzzy1 = a.matchKind === 'fuzzy' && a.distance === 1
  const bFuzzy1 = b.matchKind === 'fuzzy' && b.distance === 1
  if (!((aExact && bFuzzy1) || (bExact && aFuzzy1))) return false

  const exactHit = aExact ? a : b
  const fuzzyHit = aExact ? b : a
  const chatKind = opts.chatKind || 'unknown'
  if (chatKind === 'dm' || chatKind === 'group') {
    if (exactHit.section && exactHit.section !== chatKind) return false
    if (fuzzyHit.section && fuzzyHit.section !== 'unknown' && fuzzyHit.section !== chatKind) return false
  } else if (
    exactHit.section &&
    fuzzyHit.section &&
    exactHit.section !== 'unknown' &&
    fuzzyHit.section !== 'unknown' &&
    exactHit.section !== fuzzyHit.section
  ) {
    return false
  }

  const targetKey = foldDropdownKey(opts.targetName)
  const exactKey = foldDropdownKey(exactHit.matchedText || exactHit.lineText)
  const fuzzyKey = foldDropdownKey(fuzzyHit.matchedText || fuzzyHit.lineText)
  if (!targetKey || !exactKey || !fuzzyKey || exactKey !== targetKey) return false

  const exactChars = Array.from(exactKey)
  const fuzzyChars = Array.from(fuzzyKey)
  const lenDiff = Math.abs(exactChars.length - fuzzyChars.length)
  if (lenDiff > 1) return false

  let diffKind: 'sub' | 'insdel' = 'sub'
  let diffPos = -1
  if (lenDiff === 0) {
    if (exactChars.length < 3) return false
    let diffs = 0
    for (let i = 0; i < exactChars.length; i++) {
      if (exactChars[i] !== fuzzyChars[i]) {
        diffs += 1
        diffPos = i
        if (diffs > 1) return false
      }
    }
    if (diffs !== 1 || diffPos < 0) return false
    if (
      BLOCKED_SINGLE_CHAR_GLITCH_RE.test(exactChars[diffPos]) ||
      BLOCKED_SINGLE_CHAR_GLITCH_RE.test(fuzzyChars[diffPos])
    ) {
      return false
    }
  } else {
    diffKind = 'insdel'
    const shorter = exactChars.length < fuzzyChars.length ? exactChars : fuzzyChars
    const longer = exactChars.length < fuzzyChars.length ? fuzzyChars : exactChars
    if (shorter.length < 6) return false
    let i = 0
    let j = 0
    let extraChar = ''
    let diffs = 0
    while (i < shorter.length && j < longer.length) {
      if (shorter[i] === longer[j]) {
        i += 1
        j += 1
      } else {
        diffs += 1
        if (diffs > 1) return false
        extraChar = longer[j]
        j += 1
      }
    }
    if (j < longer.length) {
      extraChar = longer[j]
      diffs += 1
    }
    if (diffs !== 1 || BLOCKED_SINGLE_CHAR_GLITCH_RE.test(extraChar)) return false
  }

  // Without a complete catalog, only permit >= 8-char single-char substitution (fail closed on short names).
  if (!opts.catalogComplete) {
    return diffKind === 'sub' && exactChars.length >= 8
  }
  if (opts.catalogUnique === false) return false

  const rivalKeys = (opts.rivalNames || []).map((r) => foldDropdownKey(r)).filter(Boolean)
  for (const rk of rivalKeys) {
    if (rk === targetKey || rk === fuzzyKey) return false
    if (diffKind === 'sub') {
      const rChars = Array.from(rk)
      if (rChars.length === exactChars.length) {
        let sameOther = true
        for (let i = 0; i < exactChars.length; i++) {
          if (i !== diffPos && rChars[i] !== exactChars[i]) {
            sameOther = false
            break
          }
        }
        if (sameOther) return false
      }
    }
  }
  return true
}

export function mergeDropdownOcrCandidates(
  candidates: OcrMatchHit[],
  opts: DropdownMergeOptions,
): {
  selected: OcrMatchHit | null
  conflict: boolean
  canAuthorizeSubmit: false
  reasonCode: 'OK_UNIQUE_EXACT' | 'DUAL_ENGINE_ROW_CONFLICT' | 'MULTIPLE_CANDIDATES' | 'NO_EXACT_CANDIDATE'
} {
  const isSameRow = (a: OcrMatchHit, b: OcrMatchHit) => Math.abs(a.imageRect.y - b.imageRect.y) <= 14
  const textsCompatible = (a: OcrMatchHit, b: OcrMatchHit) => {
    const ka = foldDropdownKey(a.matchedText || a.lineText)
    const kb = foldDropdownKey(b.matchedText || b.lineText)
    if (ka && kb && ka === kb) return true
    return isCompatibleExactPlusSingleCharGlitch(a, b, opts)
  }

  const deduped: OcrMatchHit[] = []
  for (const cand of candidates) {
    const existingIdx = deduped.findIndex((d) => isSameRow(d, cand))
    if (existingIdx < 0) {
      deduped.push(cand)
      continue
    }
    const existing = deduped[existingIdx]
    if (existing.engine && cand.engine && existing.engine !== cand.engine && !textsCompatible(existing, cand)) {
      return {
        selected: null,
        conflict: true,
        canAuthorizeSubmit: false,
        reasonCode: 'DUAL_ENGINE_ROW_CONFLICT',
      }
    }
    const rank = (k?: OcrMatchHit['matchKind']) =>
      k === 'exact' ? 0 : k === 'truncated_prefix' ? 1 : k === 'substring' ? 2 : 3
    if (rank(cand.matchKind) < rank(existing.matchKind) || (rank(cand.matchKind) === rank(existing.matchKind) && cand.distance < existing.distance)) {
      deduped[existingIdx] = cand
    }
  }

  const exacts = deduped.filter((c) => c.matchKind === 'exact' || c.distance === 0)
  if (exacts.length === 1) {
    return { selected: exacts[0], conflict: false, canAuthorizeSubmit: false, reasonCode: 'OK_UNIQUE_EXACT' }
  }
  if (exacts.length > 1) {
    return { selected: null, conflict: true, canAuthorizeSubmit: false, reasonCode: 'MULTIPLE_CANDIDATES' }
  }
  return { selected: null, conflict: false, canAuthorizeSubmit: false, reasonCode: 'NO_EXACT_CANDIDATE' }
}

function computeLineClickRect(line: OcrLine): { x: number; y: number; width: number; height: number } {
  const words = Array.isArray(line.words) ? line.words : []
  if (words.length <= 1) {
    return { x: line.x, y: line.y, width: line.width, height: line.height }
  }
  // Drop trailing timestamp / badge words so click lands squarely on chat title
  const trailingWordRe = /^(?:\d{1,2}:\d{2}|昨天|前天|星期[一二三四五六日天]|周[一二三四五六日天]|\d{1,2}\/\d{1,2}|内部|外部|全员|部门|企业)$/
  let endIdx = words.length
  while (endIdx > 1 && trailingWordRe.test(normalizeOcrText(words[endIdx - 1].text || ''))) {
    endIdx -= 1
  }
  const kept = words.slice(0, endIdx)
  let minX = Infinity
  let minY = Infinity
  let maxR = -Infinity
  let maxB = -Infinity
  for (const w of kept) {
    minX = Math.min(minX, w.x)
    minY = Math.min(minY, w.y)
    maxR = Math.max(maxR, w.x + w.width)
    maxB = Math.max(maxB, w.y + w.height)
  }
  if (!Number.isFinite(minX) || maxR <= minX) {
    return { x: line.x, y: line.y, width: line.width, height: line.height }
  }
  return { x: minX, y: minY, width: maxR - minX, height: Math.max(1, maxB - minY) }
}

export function findOcrMatches(
  lines: OcrLine[],
  query: string,
  bounds?: { x: number; y: number; width: number; height: number },
  imageW = 0,
  imageH = 0,
): OcrMatchHit[] {
  const needleCanon = canonicalOcrKey(query)
  if (!needleCanon) return []
  const maxDist = needleCanon.length <= 3 ? 0 : needleCanon.length <= 8 ? 1 : Math.min(2, Math.floor(needleCanon.length * 0.15))
  const hits: Array<OcrMatchHit & { _prefixRank: number }> = []

  const toScreen = (rect: { x: number; y: number; width: number; height: number }) => {
    if (!bounds || imageW <= 0 || imageH <= 0) {
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
    }
    const sx = bounds.x + ((rect.x + rect.width / 2) * bounds.width) / imageW
    const sy = bounds.y + ((rect.y + rect.height / 2) * bounds.height) / imageH
    return { x: Math.round(sx), y: Math.round(sy) }
  }

  for (const line of lines || []) {
    const text = normalizeOcrText(line.rawText || '')
    const cleaned = stripSidebarRowNoise(text)
    const lineCanon = canonicalOcrKey(text)
    const cleanedCanon = canonicalOcrKey(cleaned)
    if (!lineCanon && !cleanedCanon) continue
    let dist = Infinity
    let prefixRank = 2

    const checkInclude = (hay: string) => {
      const idx = hay.indexOf(needleCanon)
      if (idx < 0) return false
      // Anti-group-mix guard: reject multi-member group titles like "联系人乙、联系人甲..." when targeting DM "联系人甲...".
      if (idx > 0 && GROUP_MULTI_MEMBER_PREFIX_RE.test(hay.slice(0, idx))) {
        return false
      }
      if (idx === 0) prefixRank = 0
      else if (prefixRank > 1) prefixRank = 1
      return true
    }

    if (checkInclude(cleanedCanon) || checkInclude(lineCanon)) {
      dist = 0
    } else if (
      needleCanon.length >= 8 &&
      cleanedCanon.length >= 6 &&
      cleanedCanon.length < needleCanon.length &&
      !GROUP_MULTI_MEMBER_PREFIX_RE.test(cleanedCanon)
    ) {
      // Ellipsis-truncated long remark/group name prefix matching (e.g. "联系人甲.示例长备注…" vs full name).
      const targetPrefix = needleCanon.slice(0, cleanedCanon.length)
      if (needleCanon.startsWith(cleanedCanon)) {
        dist = 0
        prefixRank = 0
      } else if (cleanedCanon[0] === targetPrefix[0] && levenshtein(cleanedCanon, targetPrefix) <= 1) {
        dist = 1
        prefixRank = 0
      }
    }

    if (dist > maxDist && maxDist > 0) {
      if (cleanedCanon && Math.abs(cleanedCanon.length - needleCanon.length) <= maxDist) {
        const d = levenshtein(cleanedCanon, needleCanon)
        if (d <= maxDist) {
          dist = Math.min(dist, d)
          prefixRank = 0
        }
      }
      if (dist > maxDist && Math.abs(lineCanon.length - needleCanon.length) <= maxDist) {
        const d = levenshtein(lineCanon, needleCanon)
        if (d <= maxDist) {
          dist = Math.min(dist, d)
          prefixRank = Math.min(prefixRank, 1)
        }
      }
      if (dist > maxDist && needleCanon.length >= 4) {
        const hay = cleanedCanon || lineCanon
        const slide = bestSlidingWindowDistance(hay, needleCanon, maxDist)
        if (slide && slide.dist <= maxDist) {
          const rejectedByGroupPrefix = slide.start > 0 && GROUP_MULTI_MEMBER_PREFIX_RE.test(hay.slice(0, slide.start))
          if (!rejectedByGroupPrefix) {
            dist = Math.min(dist, slide.dist)
            prefixRank = slide.start === 0 ? 0 : 1
          }
        }
      }
    }
    if (dist > maxDist) continue
    const rect = computeLineClickRect(line)
    hits.push({
      lineText: text,
      matchedText: cleaned || text,
      distance: dist,
      imageRect: rect,
      center: toScreen(rect),
      _prefixRank: prefixRank,
    })
  }
  hits.sort((a, b) => (a.distance - b.distance) || (a._prefixRank - b._prefixRank) || (a.imageRect.y - b.imageRect.y))
  return hits.map(({ _prefixRank, ...rest }) => rest)
}

export function matchTextItemInMessageOcr(itemText: string, messageOcrText: string): boolean {
  const compactMsg = canonicalOcrKey(messageOcrText || '')
  if (!compactMsg) return false
  const raw = String(itemText || '').trim()
  if (!raw) return false
  const stripPunct = (s: string) => canonicalOcrKey(s.replace(/[\p{P}\p{S}\s]+/gu, ''))
  const compactMsgNoPunct = stripPunct(messageOcrText || '')

  const candidates = new Set<string>()
  const addProbe = (slice: string) => {
    const c1 = canonicalOcrKey(slice)
    if (c1.length >= 2) candidates.add(c1)
    const c2 = stripPunct(slice)
    if (c2.length >= 2) candidates.add(c2)
  }

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const firstLine = lines[0] || raw
  const lastLine = lines[lines.length - 1] || raw
  const fullClean = stripPunct(raw)

  if (fullClean.length > 0 && fullClean.length < 4) {
    return compactMsgNoPunct.includes(fullClean) || compactMsg.includes(canonicalOcrKey(raw))
  }

  addProbe(firstLine.slice(0, 14))
  addProbe(lastLine.slice(0, 14))
  if (fullClean.length >= 10) {
    const mid = Math.floor(fullClean.length / 2) - 3
    candidates.add(fullClean.slice(mid, mid + 6))
  }
  for (const cand of candidates) {
    const needle = cand.length <= 6 ? cand : cand.slice(0, 6)
    if (needle.length >= 2 && (compactMsg.includes(needle) || compactMsgNoPunct.includes(needle))) {
      return true
    }
  }
  return false
}

export const WS_EX_TRANSPARENT = 0x00000020
export const WS_EX_TOOLWINDOW = 0x00000080
export const WS_EX_LAYERED = 0x00080000
export const WS_EX_NOACTIVATE = 0x08000000

const SHADOW_OR_OVERLAY_CLASS_RE = /^(?:PerryShadowWnd|TitleBarWindow|Tencent\.WXWork\.WedocHostWindow)$/i

interface AppPreset {
  source: 'wechat' | 'wecom'
  exeCsv: string
  preferredTitles: string[]
  preferredClasses: string[]
  auxTitles: string[]
  trayIncludes: string[]
  trayExcludes: string[]
}

const APP_PRESETS: Record<'wechat' | 'wecom', AppPreset> = {
  wechat: {
    source: 'wechat',
    exeCsv: 'Weixin.exe,WeChat.exe',
    preferredTitles: ['微信', 'WeChat', 'Weixin'],
    preferredClasses: ['Qt51514QWindowIcon', 'WeChatMainWndForPC'],
    auxTitles: ['图片查看', '视频', '朋友圈', '小程序', '公众号', 'QQ邮箱', 'QQ 邮箱'],
    trayIncludes: ['微信', 'wechat', 'weixin'],
    trayExcludes: ['企业微信'],
  },
  wecom: {
    source: 'wecom',
    exeCsv: 'WXWork.exe',
    preferredTitles: ['企业微信', 'WeCom', 'WXWork'],
    preferredClasses: ['WeWorkWindow'],
    auxTitles: ['智能助理', '预览', '图片查看', '视频', '微文档'],
    trayIncludes: ['企业微信', 'wecom', 'wxwork'],
    trayExcludes: [],
  },
}

export interface WinInfo {
  windowId: string
  pid: number
  exeName: string
  className?: string
  title: string
  exStyle?: number
  hasOwner?: boolean
  minimized: boolean
  foreground: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

export interface FilteredWindowEntry {
  windowId: string
  pid: number
  className: string
  title: string
  exStyleHex: string
  width: number
  height: number
  reason: string
}

export interface MainWindowSelection {
  selected: WinInfo | null
  filtered: FilteredWindowEntry[]
}

export function isShadowOrOverlayClass(className?: string): boolean {
  const cls = String(className || '').trim()
  if (!cls) return false
  return SHADOW_OR_OVERLAY_CLASS_RE.test(cls) || /shadow/i.test(cls)
}

export function selectMainWindow(windows: WinInfo[], source: 'wechat' | 'wecom' | AppPreset): MainWindowSelection {
  const preset = typeof source === 'string' ? APP_PRESETS[source] : source
  const filtered: FilteredWindowEntry[] = []
  const valid: WinInfo[] = []

  const recordFilter = (w: WinInfo, reason: string) => {
    const ex = (w.exStyle ?? 0) >>> 0
    filtered.push({
      windowId: w.windowId,
      pid: w.pid,
      className: w.className || '',
      title: (w.title || '').trim(),
      exStyleHex: `0x${ex.toString(16).toUpperCase().padStart(8, '0')}`,
      width: w.bounds.width,
      height: w.bounds.height,
      reason,
    })
  }

  for (const w of windows || []) {
    const title = String(w.title || '').trim()
    const ex = (w.exStyle ?? 0) >>> 0
    const cls = String(w.className || '').trim()
    const hasOwner = Boolean(w.hasOwner)
    const isPreferredTitle = preset.preferredTitles.some((t) => title === t)

    if (isShadowOrOverlayClass(cls)) {
      recordFilter(w, 'shadow_or_overlay_class')
      continue
    }
    if ((ex & WS_EX_NOACTIVATE) !== 0) {
      recordFilter(w, 'ws_ex_noactivate')
      continue
    }
    if ((ex & WS_EX_TRANSPARENT) !== 0) {
      recordFilter(w, 'ws_ex_transparent')
      continue
    }
    if ((ex & WS_EX_TOOLWINDOW) !== 0) {
      recordFilter(w, 'ws_ex_toolwindow')
      continue
    }
    if (!title) {
      recordFilter(w, 'empty_title')
      continue
    }
    if (preset.auxTitles.some((sub) => title.includes(sub))) {
      recordFilter(w, 'aux_title')
      continue
    }
    if ((ex & WS_EX_LAYERED) !== 0 && (hasOwner || !isPreferredTitle)) {
      recordFilter(w, 'ws_ex_layered_overlay')
      continue
    }
    if (hasOwner && !isPreferredTitle) {
      recordFilter(w, 'owned_subwindow')
      continue
    }
    if (!w.minimized && (w.bounds.width < 420 || w.bounds.height < 320)) {
      recordFilter(w, 'too_small')
      continue
    }
    valid.push(w)
  }

  if (valid.length === 0) {
    return { selected: null, filtered }
  }

  const scoreExactTitle = (w: WinInfo) => (preset.preferredTitles.some((t) => (w.title || '').trim() === t) ? 1 : 0)
  const scoreClass = (w: WinInfo) => (preset.preferredClasses.some((c) => (w.className || '').trim().toLowerCase() === c.toLowerCase()) ? 1 : 0)
  const scoreNonLayered = (w: WinInfo) => (((w.exStyle ?? 0) & WS_EX_LAYERED) === 0 ? 1 : 0)
  const scoreUnowned = (w: WinInfo) => (w.hasOwner ? 0 : 1)

  valid.sort((a, b) => {
    const tDiff = scoreExactTitle(b) - scoreExactTitle(a)
    if (tDiff !== 0) return tDiff
    const cDiff = scoreClass(b) - scoreClass(a)
    if (cDiff !== 0) return cDiff
    const lDiff = scoreNonLayered(b) - scoreNonLayered(a)
    if (lDiff !== 0) return lDiff
    const oDiff = scoreUnowned(b) - scoreUnowned(a)
    if (oDiff !== 0) return oDiff
    if (a.minimized !== b.minimized) return a.minimized ? 1 : -1
    if (a.foreground !== b.foreground) return a.foreground ? -1 : 1
    return (b.bounds.width * b.bounds.height) - (a.bounds.width * a.bounds.height)
  })

  return { selected: valid[0], filtered }
}

export function findExactStandaloneChatWindow(
  windows: WinInfo[],
  source: 'wechat' | 'wecom',
  sessionName: string,
): WinInfo | null {
  const preset = APP_PRESETS[source]
  const needle = normalizeOcrText(sessionName || '')
  if (!needle) return null
  for (const w of windows || []) {
    const title = String(w.title || '').trim()
    const ex = (w.exStyle ?? 0) >>> 0
    if (!title) continue
    if (isShadowOrOverlayClass(w.className)) continue
    if ((ex & (WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW)) !== 0) continue
    if (preset.preferredTitles.some((t) => title === t)) continue
    if (preset.auxTitles.some((sub) => title.includes(sub))) continue
    if (!w.minimized && (w.bounds.width < 320 || w.bounds.height < 280)) continue
    if (isStrictHeaderLineMatch(title, needle)) {
      return w
    }
  }
  return null
}

export function pickMainWindow(windows: WinInfo[], preset: AppPreset | 'wechat' | 'wecom'): WinInfo | null {
  return selectMainWindow(windows, preset).selected
}

function appendWindowAuditLog(source: 'wechat' | 'wecom', selected: WinInfo | null, filtered: FilteredWindowEntry[]): void {
  if (filtered.length === 0) return
  try {
    const base = process.env.LOCALAPPDATA || homedir()
    const logPath = join(base, 'agent-wechat-flow', 'desktop-window-audit.jsonl')
    mkdirSync(dirname(logPath), { recursive: true })
    const entry = {
      ts: new Date().toISOString(),
      source,
      selected: selected ? { windowId: selected.windowId, className: selected.className || '', title: selected.title, width: selected.bounds.width, height: selected.bounds.height } : null,
      filteredCount: filtered.length,
      filtered,
    }
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // non-fatal audit log
  }
}

export function buildSearchFocusBatchOps(params: {
  windowId: string
  guardMs: number
  hasSearchLabelHit: boolean
  searchBarPoint: { x: number; y: number }
  restoreCursor: boolean
  pacing: DesktopPacingMode
  sessionName: string
  searchShot: string
  clickSettleMs?: number
}): string[] {
  const timing = DESKTOP_TIMING_PROFILES[params.pacing]
  const humanFlag = params.pacing === 'human' ? '1' : (params.pacing === 'direct' ? '2' : '0')
  const keyHumanFlag = params.pacing === 'fast' ? '0' : '1'
  const restoreFlag = params.restoreCursor ? '1' : '0'
  const b64Name = Buffer.from(params.sessionName, 'utf8').toString('base64')
  const lines: string[] = [`GUARD\t${params.windowId}`]
  if (params.guardMs > 0) {
    lines.push(`HUMAN_GUARD\t${params.guardMs}`)
  }
  if (params.hasSearchLabelHit) {
    // Single-trigger rule: clicking the OCR-verified search box must NOT be followed by Ctrl+F.
    lines.push(`CLICK_HUMAN\t${params.searchBarPoint.x}\t${params.searchBarPoint.y}\t${restoreFlag}\t0\t${params.clickSettleMs ?? (params.pacing === 'fast' ? 18 : 28)}\t4\t${humanFlag}`)
  } else {
    lines.push(`KEY_HUMAN\tctrl+f\t${keyHumanFlag}`)
  }
  lines.push(
    `WAIT_JITTER\t${timing.searchAfterFocusMs[0]}\t${timing.searchAfterFocusMs[1]}`,
    `KEY_HUMAN\tctrl+a\t${keyHumanFlag}`,
    `WAIT_JITTER\t${timing.searchBetweenKeysMs[0]}\t${timing.searchBetweenKeysMs[1]}`,
    `KEY_HUMAN\tbackspace\t${keyHumanFlag}`,
    `WAIT_JITTER\t${timing.searchBetweenKeysMs[0]}\t${timing.searchBetweenKeysMs[1]}`,
    `CLIP_TEXT_B64\t${b64Name}`,
    `KEY_HUMAN\tctrl+v\t${keyHumanFlag}`,
    `WAIT_JITTER\t${timing.searchDropdownWaitMs[0]}\t${timing.searchDropdownWaitMs[1]}`,
    `SHOT\t${params.windowId}\t${params.searchShot}`,
    `CLIP_CLEAR`,
  )
  return lines
}

async function readRegionOcr(
  shotPath: string,
  region: 'header' | 'sidebar' | 'messages' | 'searchDropdown' | 'full',
  imgW: number,
  imgH: number,
  bounds: { x: number; y: number; width: number; height: number },
  scale = 2,
  dropdownStartY?: number,
): Promise<{ text: string; lines: OcrLine[]; hitsFor?: (q: string) => OcrMatchHit[] }> {
  let crop = '-'
  if (region === 'header') {
    const cx = imgW >= 1400 ? Math.round(imgW * 0.20) : Math.round(imgW * 0.26)
    const cw = Math.max(1, imgW - cx)
    const ch = Math.max(52, Math.min(140, Math.round(imgH * 0.16)))
    crop = `${cx},0,${cw},${ch}`
  } else if (region === 'sidebar') {
    // Cap sidebar crop so it never bleeds into the chat title pane (observed at x=316 on 1059px WXWork).
    const cw = Math.max(220, Math.min(360, Math.round(imgW * 0.29)))
    crop = `0,0,${Math.min(imgW, cw)},${imgH}`
  } else if (region === 'searchDropdown') {
    const cy = dropdownStartY !== undefined
      ? Math.max(0, Math.min(imgH - 80, Math.round(dropdownStartY)))
      : Math.round(imgH * 0.08)
    const cw = Math.max(80, Math.round(imgW * 0.46))
    const ch = Math.max(80, Math.min(imgH - cy, Math.round(imgH * 0.78)))
    crop = `0,${cy},${cw},${ch}`
  } else if (region === 'messages') {
    // Extend bottom to ~81% so the newest sent bubble right above the composer is never cropped out.
    const cx = Math.round(imgW * 0.24)
    const cy = Math.round(imgH * 0.09)
    const cw = Math.max(80, imgW - cx)
    const ch = Math.max(80, Math.min(imgH - cy, Math.round(imgH * 0.72)))
    crop = `${cx},${cy},${cw},${ch}`
  } else if (region === 'full') {
    crop = '-'
  }
  const res = await runHelper(['ocr', shotPath, 'auto', crop, String(scale)], { timeoutMs: 15_000 })
  if (!res?.ok) {
    throw new Error(res?.message || 'WinRT OCR 识别失败')
  }
  const lines: OcrLine[] = Array.isArray(res.lines) ? res.lines : []
  const text = lines.map((l) => normalizeOcrText(l.rawText || '')).filter(Boolean).join('\n')
  return {
    text,
    lines,
    hitsFor: (q: string) => findOcrMatches(lines, q, bounds, Number(res.imageWidth || imgW), Number(res.imageHeight || imgH)),
  }
}

function pngDimensions(pngPath: string): { width: number; height: number } {
  const buf = readFileSync(pngPath)
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) {
    return { width: 1000, height: 700 }
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

export interface NativeDesktopResult {
  ok: boolean
  navigateOnly?: boolean
  staged?: boolean
  delivery: SendDeliveryState
  retry: SendRetrySafety
  navigationMethod?: string
  headerOcrText?: string
  headerOcrMatched?: boolean
  ocrVerifiedTextCount?: number
  completedItems?: number
  dispatchedIndex?: number
  pasteVerified?: number
  pasteTimeouts?: number
  itemResults?: SendItemResult[]
  filteredWindows?: FilteredWindowEntry[]
  afterShotPath?: string
  code?: string
  message?: string
}

export function buildDeliveryItemOps(input: {
  windowId: string
  bounds: { x: number; y: number; width: number; height: number }
  items: SendItem[]
  source: 'wechat' | 'wecom'
  pacing: DesktopPacingMode
  submitKey?: 'return' | 'ctrl+return'
}): string[] {
  const timing = DESKTOP_TIMING_PROFILES[input.pacing]
  const keyHumanFlag = input.pacing === 'fast' ? '0' : '1'
  const submitCombo = input.submitKey === 'ctrl+return' ? 'ctrl+return' : 'return'
  const pasteWatchCrop = `${Math.round(input.bounds.width * 0.24)},${Math.round(input.bounds.height * 0.22)},${Math.max(80, Math.round(input.bounds.width * 0.74))},${Math.max(80, Math.round(input.bounds.height * 0.75))}`
  const ops: string[] = []
  for (let i = 0; i < input.items.length; i++) {
    const it = input.items[i]
    const isLast = i === input.items.length - 1
    ops.push(`ITEM_BEGIN\t${i}`)
    ops.push(`GUARD\t${input.windowId}`)
    if (it.type === 'text') {
      const b64 = Buffer.from(it.text || '', 'utf8').toString('base64')
      ops.push(`CLIP_TEXT_B64\t${b64}`)
      ops.push(`KEY_HUMAN\tctrl+v\t${keyHumanFlag}`)
      ops.push(`WAIT_JITTER\t${timing.textPasteToSubmitMs[0]}\t${timing.textPasteToSubmitMs[1]}`)
      ops.push(`GUARD\t${input.windowId}`)
      ops.push(`ITEM_DISPATCHED\t${i}`)
      ops.push(`KEY_HUMAN\t${submitCombo}\t${keyHumanFlag}`)
      ops.push(`ITEM_DONE\t${i}`)
      if (isLast) {
        const settle = timing.lastTextSettleMs[input.source]
        ops.push(`WAIT_JITTER\t${settle[0]}\t${settle[1]}`)
      } else {
        ops.push(`WAIT_JITTER\t${timing.betweenTextItemsMs[0]}\t${timing.betweenTextItemsMs[1]}`)
      }
    } else {
      ops.push(`CAPTURE_HASH\t${input.windowId}\t${pasteWatchCrop}`)
      if (it.type === 'image' && it.path) {
        ops.push(`CLIP_IMAGE\t${resolve(it.path)}`)
      } else if (it.path) {
        ops.push(`CLIP_FILE\t${resolve(it.path)}`)
      }
      ops.push(`KEY_HUMAN\tctrl+v\t${keyHumanFlag}`)
      ops.push(`WAIT_HASH_CHANGE\t${input.windowId}\t${pasteWatchCrop}\t${timing.mediaPasteWatchMinMs}\t${timing.mediaPasteWatchMaxMs}`)
      ops.push(`WAIT_JITTER\t${timing.mediaPasteToSubmitMs[0]}\t${timing.mediaPasteToSubmitMs[1]}`)
      ops.push(`GUARD\t${input.windowId}`)
      ops.push(`ITEM_DISPATCHED\t${i}`)
      ops.push(`KEY_HUMAN\t${submitCombo}\t${keyHumanFlag}`)
      ops.push(`ITEM_DONE\t${i}`)
      if (isLast) {
        ops.push(`WAIT_JITTER\t${timing.lastMediaSettleMs[0]}\t${timing.lastMediaSettleMs[1]}`)
      } else {
        ops.push(`WAIT_JITTER\t${timing.betweenMediaItemsMs[0]}\t${timing.betweenMediaItemsMs[1]}`)
      }
    }
  }
  return ops
}

function buildBatchItemResults(
  items: SendItem[],
  completedItems: number,
  dispatchedIndex: number,
  ok: boolean,
  errMsg?: string,
): SendItemResult[] {
  return items.map((it, idx) => {
    const label = it.type === 'text' ? maskSecrets(it.text || '').replace(/\s+/g, ' ').trim().slice(0, 32) : basename(it.path || it.type)
    const fileName = it.type === 'file' && it.path ? basename(it.path) : undefined
    const fileExtra = fileName ? { fileName } : {}
    if (idx < completedItems) {
      return { index: idx, type: it.type, label, ...fileExtra, status: 'executed_unverified' as const }
    }
    if (!ok && idx === dispatchedIndex) {
      return { index: idx, type: it.type, label, ...fileExtra, status: 'pending_verify' as const, detail: errMsg }
    }
    if (!ok) {
      return { index: idx, type: it.type, label, ...fileExtra, status: 'not_attempted' as const }
    }
    return { index: idx, type: it.type, label, ...fileExtra, status: 'executed_unverified' as const }
  })
}

export async function nativeOpenOrSendChat(opts: {
  source: 'wechat' | 'wecom'
  sessionName: string
  navigateOnly?: boolean
  stageOnly?: boolean
  items?: SendItem[]
  navigationMode?: 'auto' | 'keyboard_first'
  submitKey?: 'return' | 'ctrl+return'
  pacing?: DesktopPacingMode
  humanGuardMs?: number
  restoreCursor?: boolean
  restoreFocus?: boolean
  fallbackSearchQuery?: string
  saveAfterShot?: string
}): Promise<NativeDesktopResult> {
  const preset = APP_PRESETS[opts.source]
  const pacing: DesktopPacingMode =
    opts.pacing === 'fast' || opts.pacing === 'human' || opts.pacing === 'direct'
      ? opts.pacing
      : defaultPacingForSource(opts.source)
  const timing = DESKTOP_TIMING_PROFILES[pacing]
  const moveModeFlag = pacing === 'human' ? '1' : (pacing === 'direct' ? '2' : '0')
  const keyHumanFlag = pacing === 'fast' ? '0' : '1'
  const guardMs = Math.max(0, Math.min(10_000, Math.round(opts.humanGuardMs ?? DEFAULT_HUMAN_GUARD_MS)))
  const restoreCursor = opts.restoreCursor ?? (!opts.navigateOnly && !opts.stageOnly)
  const restoreFocus = opts.restoreFocus ?? (!opts.navigateOnly && !opts.stageOnly)
  const workDir = mkdtempSync(join(tmpdir(), 'im-native-send-'))

  const randBetween = (minMs: number, maxMs: number) =>
    Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs))

  let prevFgWindowId = ''
  let prevCursorPos: { x: number; y: number } | null = null
  let didTakeForeground = false
  let contextRestored = false

  const restoreSavedContextIfNeeded = async () => {
    if (!didTakeForeground || contextRestored || (!restoreCursor && !restoreFocus)) return
    contextRestored = true
    if (!prevFgWindowId && !prevCursorPos) return
    await runHelper([
      'restore-context',
      prevFgWindowId || '-',
      String(prevCursorPos ? prevCursorPos.x : 0),
      String(prevCursorPos ? prevCursorPos.y : 0),
      restoreCursor && prevCursorPos ? '1' : '0',
      restoreFocus && prevFgWindowId ? '1' : '0',
    ], { timeoutMs: 5000 }).catch(() => null)
  }

  const scanPopupRisk = async (pid: number, knownWindowIds: Set<string>, tag: string) => {
    const curList = await runHelper(['list-windows', preset.exeCsv], { timeoutMs: 8000 }).catch(() => null)
    const curWins: WinInfo[] = Array.isArray(curList?.windows) ? curList.windows : []
    const popups = curWins.filter(
      (w) =>
        w.pid === pid &&
        !knownWindowIds.has(w.windowId) &&
        !isShadowOrOverlayClass(w.className) &&
        w.bounds.width >= 160 &&
        w.bounds.height >= 100,
    )
    for (const pop of popups) {
      const popShot = join(workDir, `popup-${tag}-${pop.windowId}.png`)
      try {
        await runHelper(['screenshot-bg', pop.windowId, popShot], { timeoutMs: 8000 })
        if (!existsSync(popShot)) {
          await runHelper(['screenshot', pop.windowId, popShot], { timeoutMs: 8000 })
        }
        if (!existsSync(popShot)) continue
        const pDims = pngDimensions(popShot)
        const pOcr = await readRegionOcr(popShot, 'full', pDims.width, pDims.height, pop.bounds, 2)
        const sig = detectRiskControlSignal(pOcr.text)
        if (sig.triggered) {
          return { triggered: true, keyword: sig.keyword, code: sig.code, title: pop.title }
        }
      } catch {
        // non-fatal popup OCR
      }
    }
    return { triggered: false as const }
  }

  const scanFullShotForRisk = async (shotPath: string, dims: { width: number; height: number }, bounds: { x: number; y: number; width: number; height: number }) => {
    try {
      const fullOcr = await readRegionOcr(shotPath, 'full', dims.width, dims.height, bounds, 2)
      return detectRiskControlSignal(fullOcr.text)
    } catch {
      return { triggered: false as const }
    }
  }

  const buildItemOpsForBatch = (
    windowId: string,
    bounds: { x: number; y: number; width: number; height: number },
    items: SendItem[],
  ): string[] => buildDeliveryItemOps({
    windowId,
    bounds,
    items,
    source: opts.source,
    pacing,
    submitKey: opts.submitKey,
  })

  try {
    if (opts.stageOnly && (opts.items?.length || 0) > 1) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'STAGE_MULTI_ITEM_UNSUPPORTED',
        message: `半自动 --stage-only 模式仅支持 1 条消息（当前 ${opts.items!.length} 条），已拒绝静默丢弃后续条目；请拆分为单条或去掉 --stage-only`,
      }
    }
    const env = await runNativeDesktopEnv()
    if (!env.ok || env.isInteractiveDefaultDesktop === false) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'DESKTOP_SANDBOX_ISOLATED',
        message: env.error || '当前不在交互式桌面会话 (WinSta0\\Default)，无法操作聊天窗口',
      }
    }

    let listRes = await runHelper(['list-windows', preset.exeCsv], { timeoutMs: 8000 })
    let allWins: WinInfo[] = Array.isArray(listRes?.windows) ? listRes.windows : []
    const standaloneWin = findExactStandaloneChatWindow(allWins, opts.source, opts.sessionName)
    let selection = selectMainWindow(allWins, preset)
    let win = standaloneWin || selection.selected
    let isStandaloneWin = Boolean(standaloneWin)

    if (!win) {
      await runHelper(['tray-activate', preset.trayIncludes.join(','), preset.trayExcludes.join(',') || '-'], { timeoutMs: 10_000 }).catch(() => null)
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 250))
        listRes = await runHelper(['list-windows', preset.exeCsv], { timeoutMs: 8000 })
        allWins = Array.isArray(listRes?.windows) ? listRes.windows : []
        const sw = findExactStandaloneChatWindow(allWins, opts.source, opts.sessionName)
        selection = selectMainWindow(allWins, preset)
        win = sw || selection.selected
        isStandaloneWin = Boolean(sw)
        if (win) break
      }
    }
    appendWindowAuditLog(opts.source, win, selection.filtered)
    if (!win) {
      for (const cand of allWins) {
        if (!isShadowOrOverlayClass(cand.className) && cand.bounds.width >= 160 && cand.bounds.height >= 120) {
          const popShot = join(workDir, `pre-window-${cand.windowId}.png`)
          try {
            await runHelper(['screenshot-bg', cand.windowId, popShot], { timeoutMs: 8000 })
            if (existsSync(popShot)) {
              const pDims = pngDimensions(popShot)
              const pOcr = await readRegionOcr(popShot, 'full', pDims.width, pDims.height, cand.bounds, 2)
              const sig = detectRiskControlSignal(pOcr.text)
              if (sig.triggered) {
                return {
                  ok: false,
                  delivery: 'not_delivered',
                  retry: 'unsafe',
                  code: 'RISK_CONTROL_DETECTED',
                  filteredWindows: selection.filtered,
                  message: `检测到客户端风控/掉线弹窗（命中: ${sig.keyword} / ${sig.code}），已熔断中止发送`,
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'WINDOW_NOT_FOUND',
        filteredWindows: selection.filtered,
        message: `未发现已登录的${opts.source === 'wecom' ? '企业微信' : '微信'}主窗口，请先确认客户端处于登录状态`,
      }
    }
    const knownWinIdsBefore = new Set(allWins.filter((w) => w.pid === win!.pid).map((w) => w.windowId))

    // Pre-send check for already-open risk/verify modal dialogs owned by the client process (background PrintWindow)
    const preOwnedDialogs = allWins.filter(
      (w) =>
        w.pid === win!.pid &&
        w.windowId !== win!.windowId &&
        !isShadowOrOverlayClass(w.className) &&
        (Boolean(w.hasOwner) || /(安全|验证|异常|提示)/.test(w.title || '')) &&
        w.bounds.width >= 180 &&
        w.bounds.height >= 120,
    )
    for (const dlg of preOwnedDialogs) {
      const dlgShot = join(workDir, `pre-dialog-${dlg.windowId}.png`)
      try {
        await runHelper(['screenshot-bg', dlg.windowId, dlgShot], { timeoutMs: 8000 })
        if (existsSync(dlgShot)) {
          const dDims = pngDimensions(dlgShot)
          const dOcr = await readRegionOcr(dlgShot, 'full', dDims.width, dDims.height, dlg.bounds, 2)
          const dSig = detectRiskControlSignal(dOcr.text)
          if (dSig.triggered) {
            return {
              ok: false,
              delivery: 'not_delivered',
              retry: 'unsafe',
              code: 'RISK_CONTROL_DETECTED',
              filteredWindows: selection.filtered,
              message: `发送前检测到客户端模态风控/验证弹窗（命中: ${dSig.keyword} / ${dSig.code}），已熔断中止发送`,
            }
          }
        }
      } catch {
        // non-fatal dialog OCR
      }
    }

    const windowId = win.windowId
    let bounds = win.bounds
    let didFocusOnce = false
    let guardSatisfied = false

    const ensureFocusedOnce = async (): Promise<NativeDesktopResult | null> => {
      if (didFocusOnce) return null
      let focusRes = await runHelper(['focus', windowId, String(win!.pid)], { timeoutMs: 10_000 })
      if (focusRes?.ok && !focusRes.focused) {
        await new Promise((r) => setTimeout(r, 110))
        focusRes = await runHelper(['focus', windowId, String(win!.pid)], { timeoutMs: 10_000 })
      }
      if (!focusRes?.ok || !focusRes.focused) {
        return {
          ok: false,
          delivery: 'not_delivered',
          retry: 'safe',
          code: 'DESKTOP_FOCUS_FAILED',
          filteredWindows: selection.filtered,
          message: '未能将目标聊天窗口置为前台，已中止操作以防误投',
        }
      }
      didFocusOnce = true
      didTakeForeground = true
      if (typeof focusRes.prevForegroundWindowId === 'string' && focusRes.prevForegroundWindowId) {
        prevFgWindowId = focusRes.prevForegroundWindowId
      }
      if (focusRes.prevCursor && typeof focusRes.prevCursor.x === 'number' && typeof focusRes.prevCursor.y === 'number') {
        prevCursorPos = { x: focusRes.prevCursor.x, y: focusRes.prevCursor.y }
      }
      if (focusRes.bounds) bounds = focusRes.bounds
      return null
    }

    // Stage A: Background silent preflight (PrintWindow only, never steals focus while doing OCR!)
    const shot0 = join(workDir, 'session-initial.png')
    let bgCaptured = false
    if (!win.minimized) {
      const bgRes = await runHelper(['screenshot-bg', windowId, shot0], { timeoutMs: 8000 }).catch(() => null)
      if (bgRes?.ok && !bgRes.uniform && existsSync(shot0)) {
        bgCaptured = true
      }
    }
    if (!bgCaptured) {
      const focusErr = await ensureFocusedOnce()
      if (focusErr) return focusErr
      await runHelper(['screenshot', windowId, shot0], { timeoutMs: 10_000 })
    }

    let dims = pngDimensions(shot0)
    const header0 = isStandaloneWin
      ? { text: win.title, lines: [] as OcrLine[] }
      : await readRegionOcr(shot0, 'header', dims.width, dims.height, bounds, 2)
    const preRisk = detectRiskControlSignal(header0.text)
    if (preRisk.triggered) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'unsafe',
        code: 'RISK_CONTROL_DETECTED',
        filteredWindows: selection.filtered,
        message: `发送前标题栏检测到风控/掉线信号（命中: ${preRisk.keyword} / ${preRisk.code}），已熔断中止发送`,
      }
    }

    let navMethod = ''
    let navMatched = isStandaloneWin || isStrictHeaderLineMatch(header0.text, opts.sessionName)
    let navShot = shot0
    let lastHeaderText = header0.text

    if (navMatched) {
      navMethod = isStandaloneWin ? 'standalone_window' : 'already_active'
    }

    // Prepare sidebar OCR & search box location while still in background (zero focus stealing!).
    let searchBarPoint: { x: number; y: number } = {
      x: bounds.x + Math.round(bounds.width * 0.18),
      y: bounds.y + Math.max(42, Math.round(bounds.height * 0.08)),
    }
    let searchLabelHit: OcrMatchHit | undefined
    let hasSearchLabelHit = false
    let sbHit: OcrMatchHit | undefined

    if (!isStandaloneWin) {
      const sbOcr = await readRegionOcr(shot0, 'sidebar', dims.width, dims.height, bounds, 2)
      if (shouldRunFullWindowRiskScan({ headerText: header0.text, sidebarLineCount: sbOcr.lines.length })) {
        const fullPreRisk = await scanFullShotForRisk(shot0, dims, bounds)
        if (fullPreRisk.triggered) {
          return {
            ok: false,
            delivery: 'not_delivered',
            retry: 'unsafe',
            code: 'RISK_CONTROL_DETECTED',
            filteredWindows: selection.filtered,
            message: `发送前全窗扫描检测到风控/掉线信号（命中: ${fullPreRisk.keyword} / ${fullPreRisk.code}），已熔断中止发送`,
          }
        }
      }
      searchLabelHit = sbOcr.hitsFor?.('搜索').find((h) => h.imageRect.y < Math.round(dims.height * 0.16))
      hasSearchLabelHit = Boolean(searchLabelHit)
      if (searchLabelHit) {
        searchBarPoint = searchLabelHit.center
      }
      if (!navMatched && opts.navigationMode !== 'keyboard_first') {
        const minY = Math.min(54, Math.round(dims.height * 0.08))
        sbHit = sbOcr.hitsFor?.(opts.sessionName).find((h) => h.imageRect.y >= minY)
        if (!sbHit) {
          const sbOcrHi = await readRegionOcr(shot0, 'sidebar', dims.width, dims.height, bounds, 3).catch(() => null)
          if (sbOcrHi) {
            sbHit = sbOcrHi.hitsFor?.(opts.sessionName).find((h) => h.imageRect.y >= minY)
          }
        }
      }
    }

    // Fast atomic burst path: chat is already active (or exact standalone window) and we are sending directly.
    const items = opts.items || []
    if (navMatched && !opts.navigateOnly && !opts.stageOnly && items.length > 0) {
      const beforeShot = join(workDir, 'before-delivery.png')
      const afterShot = join(workDir, 'after-delivery.png')
      const compX = Math.round(bounds.x + bounds.width * (isStandaloneWin ? 0.50 : 0.62))
      const compY = Math.round(bounds.y + bounds.height * 0.85)
      const atomicLines: string[] = []
      if (guardMs > 0 && !didFocusOnce) {
        atomicLines.push(`HUMAN_GUARD\t${guardMs}`)
      }
      atomicLines.push(
        'SAVE_CONTEXT',
        `FOCUS\t${windowId}\t${win.pid}`,
        `GUARD\t${windowId}`,
        `SHOT\t${windowId}\t${beforeShot}`,
        `CLICK_HUMAN\t${compX}\t${compY}\t0\t0\t${pacing === 'fast' ? 16 : 24}\t6\t${moveModeFlag}`,
        ...buildItemOpsForBatch(windowId, bounds, items),
        `SHOT\t${windowId}\t${afterShot}`,
      )
      if (restoreCursor || restoreFocus) {
        atomicLines.push(`RESTORE_CONTEXT\t${restoreCursor ? '1' : '0'}\t${restoreFocus ? '1' : '0'}`)
      }
      atomicLines.push('CLIP_CLEAR')

      const batchTimeoutMs = Math.max(60_000, 20_000 + items.length * 6_000)
      const atomicRes = await runHelper(['deliver-batch'], {
        stdinText: atomicLines.join('\n'),
        timeoutMs: batchTimeoutMs,
      })
      if (restoreCursor || restoreFocus) contextRestored = true
      const atomicCompleted = typeof atomicRes?.completedItems === 'number' ? atomicRes.completedItems : (atomicRes?.ok ? items.length : 0)
      const atomicDispatchedIdx = typeof atomicRes?.dispatchedIndex === 'number' ? atomicRes.dispatchedIndex : (atomicRes?.dispatched ? 0 : -1)
      if (!atomicRes?.ok) {
        const dispatched = Boolean(atomicRes?.dispatched)
        const errMsg = String(atomicRes?.message || '连贯桌面投递批处理执行失败')
        return {
          ok: false,
          delivery: dispatched ? 'unknown' : 'not_delivered',
          retry: dispatched ? 'unsafe' : 'safe',
          code: String(atomicRes?.code || 'DELIVER_BATCH_FAILED'),
          completedItems: atomicCompleted,
          dispatchedIndex: atomicDispatchedIdx,
          pasteVerified: typeof atomicRes?.pasteVerified === 'number' ? atomicRes.pasteVerified : undefined,
          pasteTimeouts: typeof atomicRes?.pasteTimeouts === 'number' ? atomicRes.pasteTimeouts : undefined,
          itemResults: buildBatchItemResults(items, atomicCompleted, atomicDispatchedIdx, false, errMsg),
          filteredWindows: selection.filtered,
          message: errMsg,
        }
      }

      // Stage C: Silent post-verification after user's original window/cursor are already restored!
      const popupRisk = await scanPopupRisk(win.pid, knownWinIdsBefore, 'post')
      if (popupRisk.triggered) {
        return {
          ok: false,
          delivery: 'unknown',
          retry: 'unsafe',
          code: 'RISK_CONTROL_DETECTED',
          filteredWindows: selection.filtered,
          message: `发送后检测到客户端风控/掉线弹窗（命中: ${popupRisk.keyword} / ${popupRisk.code}），已触发冷却熔断`,
        }
      }
      if (!existsSync(beforeShot) || !existsSync(afterShot)) {
        return {
          ok: false,
          delivery: 'executed_unverified',
          retry: 'unsafe',
          code: 'VISUAL_SCREENSHOT_MISSING',
          filteredWindows: selection.filtered,
          message: '发送后截图未生成，状态未核验（禁止自动重发）',
        }
      }
      const afterDims = pngDimensions(afterShot)
      const msgLeft = isStandaloneWin ? 0.04 : 0.24
      const msgWidth = isStandaloneWin ? 0.92 : 0.74
      const msgCrop = `${Math.round(afterDims.width * msgLeft)},${Math.round(afterDims.height * 0.09)},${Math.max(80, Math.round(afterDims.width * msgWidth))},${Math.max(80, Math.min(afterDims.height - Math.round(afterDims.height * 0.09), Math.round(afterDims.height * 0.72)))}`
      const [hBefore, hAfter] = await Promise.all([
        runHelper(['region-hash', beforeShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
        runHelper(['region-hash', afterShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
      ])
      if (hBefore?.sha256 && hAfter?.sha256 && hBefore.sha256 === hAfter.sha256) {
        const postUnchangedRisk = await scanFullShotForRisk(afterShot, afterDims, bounds)
        if (postUnchangedRisk.triggered) {
          return {
            ok: false,
            delivery: 'unknown',
            retry: 'unsafe',
            code: 'RISK_CONTROL_DETECTED',
            filteredWindows: selection.filtered,
            message: `发送后全窗补扫检测到风控/掉线弹窗（命中: ${postUnchangedRisk.keyword} / ${postUnchangedRisk.code}），已触发冷却熔断`,
          }
        }
        return {
          ok: false,
          delivery: 'executed_unverified',
          retry: 'unsafe',
          code: 'VISUAL_STATE_UNCHANGED',
          filteredWindows: selection.filtered,
          message: '消息显示区画面未发生视觉变化（若客户端采用 Ctrl+Enter 发送，请加 --submit-key ctrl+return；排查前严禁重复重发）',
        }
      }
      const postHeader = isStandaloneWin
        ? { text: win.title }
        : await readRegionOcr(afterShot, 'header', afterDims.width, afterDims.height, bounds, 2)
      const postRisk = detectRiskControlSignal(postHeader.text)
      if (postRisk.triggered) {
        return {
          ok: false,
          delivery: 'unknown',
          retry: 'unsafe',
          code: 'RISK_CONTROL_DETECTED',
          filteredWindows: selection.filtered,
          message: `发送后标题栏检测到风控/掉线信号（命中: ${postRisk.keyword} / ${postRisk.code}），已触发冷却熔断`,
        }
      }
      let ocrVerifiedTextCount = 0
      const textItems = items.filter((it) => it.type === 'text' && it.text)
      if (textItems.length > 0) {
        try {
          const msgOcr = await readRegionOcr(afterShot, 'messages', afterDims.width, afterDims.height, bounds, 2)
          for (const t of textItems) {
            if (matchTextItemInMessageOcr(t.text || '', msgOcr.text)) ocrVerifiedTextCount += 1
          }
        } catch {
          // non-fatal
        }
      }
      let afterShotPath: string | undefined
      if (opts.saveAfterShot) {
        mkdirSync(dirname(opts.saveAfterShot), { recursive: true })
        copyFileSync(afterShot, opts.saveAfterShot)
        afterShotPath = opts.saveAfterShot
      }
      return {
        ok: true,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        navigationMethod: navMethod,
        headerOcrText: postHeader.text,
        headerOcrMatched: true,
        ocrVerifiedTextCount,
        completedItems: atomicCompleted,
        dispatchedIndex: atomicDispatchedIdx,
        pasteVerified: typeof atomicRes?.pasteVerified === 'number' ? atomicRes.pasteVerified : undefined,
        pasteTimeouts: typeof atomicRes?.pasteTimeouts === 'number' ? atomicRes.pasteTimeouts : undefined,
        itemResults: buildBatchItemResults(items, atomicCompleted, atomicDispatchedIdx, true),
        filteredWindows: selection.filtered,
        ...(afterShotPath ? { afterShotPath } : {}),
      }
    }

    // Stage B (navigation needed): focus once right before executing click/search burst.
    const focusErrNav = await ensureFocusedOnce()
    if (focusErrNav) return focusErrNav

    // 2. Visible sidebar click
    if (!navMatched && sbHit) {
      const sbClickRes = await runHelper([
        'click-restore',
        String(sbHit.center.x),
        String(sbHit.center.y),
        '0',
        String(guardMs),
        String(pacing === 'fast' ? 16 : 22),
        moveModeFlag,
      ], { timeoutMs: 15_000 })
      guardSatisfied = true
      if (!sbClickRes?.ok && sbClickRes?.code === 'HUMAN_ACTIVITY_DETECTED') {
        return {
          ok: false,
          delivery: 'not_delivered',
          retry: 'safe',
          code: 'HUMAN_ACTIVITY_DETECTED',
          filteredWindows: selection.filtered,
          message: String(sbClickRes.message || '检测到用户正在操作键鼠，已礼让中止发送'),
        }
      }
      await new Promise((r) => setTimeout(r, randBetween(timing.afterSidebarClickMs[0], timing.afterSidebarClickMs[1])))
      const shot1 = join(workDir, 'session-after-sidebar.png')
      await runHelper(['screenshot', windowId, shot1], { timeoutMs: 10_000 })
      dims = pngDimensions(shot1)
      const h1 = await readRegionOcr(shot1, 'header', dims.width, dims.height, bounds, 2)
      lastHeaderText = h1.text
      navShot = shot1
      if (isStrictHeaderLineMatch(h1.text, opts.sessionName)) {
        navMatched = true
        navMethod = 'sidebar_click'
      }
    }

    // 3. Single-trigger search helper (supports fallbackSearchQuery e.g. unique WeChat ID when displayName collides)
    const trySearchNavigate = async (queryText: string, tag: string): Promise<boolean> => {
      const preSearchSidebarCrop = `0,${Math.round(dims.height * 0.12)},${Math.max(80, Math.round(dims.width * 0.30))},${Math.max(80, Math.round(dims.height * 0.74))}`
      const preSearchHashRes = await runHelper(['region-hash', navShot, preSearchSidebarCrop], { timeoutMs: 8000 }).catch(() => null)
      const searchShot = join(workDir, `session-search-${tag}.png`)
      const searchBatchLines = buildSearchFocusBatchOps({
        windowId,
        guardMs: guardSatisfied ? 0 : guardMs,
        hasSearchLabelHit,
        searchBarPoint,
        restoreCursor: false,
        pacing,
        sessionName: queryText,
        searchShot,
        clickSettleMs: pacing === 'fast' ? 16 : 24,
      })
      guardSatisfied = true
      const sbRes = await runHelper(['deliver-batch'], { stdinText: searchBatchLines.join('\n'), timeoutMs: 25_000 })
      if (!sbRes?.ok && sbRes?.code === 'HUMAN_ACTIVITY_DETECTED') {
        throw Object.assign(new Error(String(sbRes.message || '检测到用户正在操作键鼠，已礼让中止发送')), { code: 'HUMAN_ACTIVITY_DETECTED' })
      }
      if (!sbRes?.ok || !existsSync(searchShot)) return false

      navShot = searchShot
      dims = pngDimensions(searchShot)
      const postSearchSidebarCrop = `0,${Math.round(dims.height * 0.12)},${Math.max(80, Math.round(dims.width * 0.30))},${Math.max(80, Math.round(dims.height * 0.74))}`
      const postSearchHashRes = await runHelper(['region-hash', searchShot, postSearchSidebarCrop], { timeoutMs: 8000 }).catch(() => null)
      const sidebarChanged = Boolean(
        preSearchHashRes?.sha256 &&
        postSearchHashRes?.sha256 &&
        preSearchHashRes.sha256 !== postSearchHashRes.sha256,
      )

      const dropStartY = Math.max(
        Math.round(dims.height * 0.11),
        searchLabelHit ? Math.round(searchLabelHit.imageRect.y + searchLabelHit.imageRect.height + 6) : 0,
      )
      const dropOcr = await readRegionOcr(searchShot, 'searchDropdown', dims.width, dims.height, bounds, 2, dropStartY)
      const minDropY = Math.min(Math.max(82, dropStartY), Math.round(dims.height * 0.18))
      const dropHit = dropOcr.hitsFor?.(opts.sessionName).find((h) => h.imageRect.y >= minDropY)
      const dropCanon = canonicalOcrKey(dropOcr.text)
      const queryCanon = canonicalOcrKey(queryText)
      const queryHead = queryCanon.slice(0, Math.min(4, queryCanon.length))
      const hasSearchKeywords = /(联系人|群聊|聊天记录|最常使用|网络查找|企业通讯录|搜一搜|功能|更多联系人|更多群聊)/.test(dropOcr.text)
      const searchDropdownVisible =
        sidebarChanged &&
        (Boolean(dropHit) || hasSearchKeywords || (queryHead.length >= 2 && dropCanon.includes(queryHead)))

      if (opts.navigationMode !== 'keyboard_first' && dropHit && sidebarChanged) {
        await runHelper([
          'click-restore',
          String(dropHit.center.x),
          String(dropHit.center.y),
          '0',
          '0',
          String(pacing === 'fast' ? 16 : 22),
          moveModeFlag,
        ], { timeoutMs: 10_000 })
        await new Promise((r) => setTimeout(r, randBetween(timing.afterDropdownClickMs[0], timing.afterDropdownClickMs[1])))
        const shotDrop = join(workDir, `session-after-drop-${tag}.png`)
        await runHelper(['screenshot', windowId, shotDrop], { timeoutMs: 10_000 })
        dims = pngDimensions(shotDrop)
        const hDrop = await readRegionOcr(shotDrop, 'header', dims.width, dims.height, bounds, 2)
        lastHeaderText = hDrop.text
        navShot = shotDrop
        if (isStrictHeaderLineMatch(hDrop.text, opts.sessionName)) {
          navMatched = true
          navMethod = tag === 'fallback' ? 'fallback_search_dropdown' : 'search_dropdown_click'
          return true
        }
      }

      if (!navMatched && searchDropdownVisible) {
        const shotEnter = join(workDir, `session-after-enter-${tag}.png`)
        const enterBatch = [
          `GUARD\t${windowId}`,
          `KEY_HUMAN\treturn\t${keyHumanFlag}`,
          `WAIT_JITTER\t${timing.afterEnterMs[0]}\t${timing.afterEnterMs[1]}`,
          `SHOT\t${windowId}\t${shotEnter}`,
        ].join('\n')
        await runHelper(['deliver-batch'], { stdinText: enterBatch, timeoutMs: 15_000 })
        if (existsSync(shotEnter)) {
          navShot = shotEnter
          dims = pngDimensions(shotEnter)
          const hEnter = await readRegionOcr(shotEnter, 'header', dims.width, dims.height, bounds, 2)
          lastHeaderText = hEnter.text
          if (isStrictHeaderLineMatch(hEnter.text, opts.sessionName)) {
            navMatched = true
            navMethod = tag === 'fallback' ? 'fallback_search_enter' : 'search_enter'
            return true
          }
        }
      } else if (!navMatched) {
        const cleanupBatch = [
          `GUARD\t${windowId}`,
          `KEY_HUMAN\tctrl+a\t${keyHumanFlag}`,
          `KEY_HUMAN\tbackspace\t${keyHumanFlag}`,
          `KEY_HUMAN\tescape\t${keyHumanFlag}`,
        ].join('\n')
        await runHelper(['deliver-batch'], { stdinText: cleanupBatch, timeoutMs: 10_000 }).catch(() => null)
      }
      return false
    }

    if (!navMatched) {
      try {
        await trySearchNavigate(opts.sessionName, 'primary')
        const fb = opts.fallbackSearchQuery?.trim()
        if (!navMatched && fb && fb !== opts.sessionName && !/^wxid_/i.test(fb)) {
          await trySearchNavigate(fb, 'fallback')
        }
      } catch (err: any) {
        if (err?.code === 'HUMAN_ACTIVITY_DETECTED') {
          return {
            ok: false,
            delivery: 'not_delivered',
            retry: 'safe',
            code: 'HUMAN_ACTIVITY_DETECTED',
            filteredWindows: selection.filtered,
            message: String(err.message || '检测到用户正在操作键鼠，已礼让中止发送'),
          }
        }
        throw err
      }
    }

    if (opts.navigateOnly) {
      let afterShotPath = opts.saveAfterShot
      if (afterShotPath && existsSync(navShot)) {
        mkdirSync(dirname(afterShotPath), { recursive: true })
        copyFileSync(navShot, afterShotPath)
      }
      return {
        ok: true,
        navigateOnly: true,
        delivery: 'dry_run',
        retry: 'not_needed',
        navigationMethod: navMethod || 'navigate_only_search',
        headerOcrText: lastHeaderText,
        headerOcrMatched: navMatched,
        filteredWindows: selection.filtered,
        ...(afterShotPath ? { afterShotPath } : {}),
      }
    }

    if (!navMatched) {
      // Mandatory full-window risk-control scan when navigation fails (catches centered verify modals).
      if (existsSync(navShot) && shouldRunFullWindowRiskScan({ headerText: lastHeaderText, navMatched: false })) {
        const navDims = pngDimensions(navShot)
        const navRisk = await scanFullShotForRisk(navShot, navDims, bounds)
        if (navRisk.triggered) {
          return {
            ok: false,
            delivery: 'not_delivered',
            retry: 'unsafe',
            code: 'RISK_CONTROL_DETECTED',
            filteredWindows: selection.filtered,
            message: `导航失败全窗补扫检测到风控/掉线弹窗（命中: ${navRisk.keyword} / ${navRisk.code}），已熔断中止发送`,
          }
        }
      }
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'CHAT_TARGET_UNVERIFIED',
        filteredWindows: selection.filtered,
        message: `窗口顶部标题 OCR (${lastHeaderText || '空'}) 未能匹配 "${opts.sessionName}"，已拦截发送（未粘贴任何消息）`,
      }
    }

    if (items.length === 0) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'INVALID_ARGS',
        filteredWindows: selection.filtered,
        message: '缺少待发送消息内容',
      }
    }

    // 4. Atomic cohesive delivery batch into verified active chat composer (stageOnly stops before submit)
    const beforeShot = join(workDir, 'before-delivery.png')
    const afterShot = join(workDir, 'after-delivery.png')
    const compX = Math.round(bounds.x + bounds.width * 0.62)
    const compY = Math.round(bounds.y + bounds.height * 0.85)

    const lines: string[] = [`GUARD\t${windowId}`]
    if (guardMs > 0 && !guardSatisfied) {
      lines.push(`HUMAN_GUARD\t${guardMs}`)
    }
    lines.push(
      `SHOT\t${windowId}\t${beforeShot}`,
      `CLICK_HUMAN\t${compX}\t${compY}\t0\t0\t${pacing === 'fast' ? 16 : 24}\t6\t${moveModeFlag}`,
    )

    if (opts.stageOnly) {
      const stageItem = items[0]
      lines.push(`GUARD\t${windowId}`)
      if (stageItem.type === 'text') {
        const b64 = Buffer.from(stageItem.text || '', 'utf8').toString('base64')
        lines.push(`CLIP_TEXT_B64\t${b64}`)
      } else if (stageItem.type === 'image' && stageItem.path) {
        lines.push(`CLIP_IMAGE\t${resolve(stageItem.path)}`)
      } else if (stageItem.path) {
        lines.push(`CLIP_FILE\t${resolve(stageItem.path)}`)
      }
      lines.push(`KEY_HUMAN\tctrl+v\t${keyHumanFlag}`)
      lines.push(`WAIT_JITTER\t180\t300`)
      lines.push(`SHOT\t${windowId}\t${afterShot}`)
      lines.push('CLIP_CLEAR')

      const stageRes = await runHelper(['deliver-batch'], { stdinText: lines.join('\n'), timeoutMs: 30_000 })
      if (!stageRes?.ok) {
        return {
          ok: false,
          delivery: 'not_delivered',
          retry: 'safe',
          code: String(stageRes?.code || 'STAGE_FAILED'),
          filteredWindows: selection.filtered,
          message: String(stageRes?.message || '半自动填入草稿失败'),
        }
      }
      let afterShotPath: string | undefined
      if (opts.saveAfterShot && existsSync(afterShot)) {
        mkdirSync(dirname(opts.saveAfterShot), { recursive: true })
        copyFileSync(afterShot, opts.saveAfterShot)
        afterShotPath = opts.saveAfterShot
      }
      return {
        ok: true,
        staged: true,
        delivery: 'not_delivered',
        retry: 'not_needed',
        navigationMethod: navMethod,
        headerOcrText: lastHeaderText,
        headerOcrMatched: true,
        filteredWindows: selection.filtered,
        ...(afterShotPath ? { afterShotPath } : {}),
        message: '已定位会话并填入草稿（stage-only 模式，未触发发送，请人工确认后按回车）',
      }
    }

    lines.push(...buildItemOpsForBatch(windowId, bounds, items))
    lines.push(`SHOT\t${windowId}\t${afterShot}`)
    const savedCursorSnap = prevCursorPos as { x: number; y: number } | null
    if (restoreCursor && savedCursorSnap) {
      lines.push(`RESTORE_CURSOR\t${savedCursorSnap.x}\t${savedCursorSnap.y}`)
    }
    if (restoreFocus && prevFgWindowId) {
      lines.push(`RESTORE_WINDOW\t${prevFgWindowId}`)
    }
    lines.push('CLIP_CLEAR')

    const batchTimeoutMs = Math.max(60_000, 20_000 + items.length * 6_000)
    const batchRes = await runHelper(['deliver-batch'], {
      stdinText: lines.join('\n'),
      timeoutMs: batchTimeoutMs,
    })
    if ((restoreCursor && savedCursorSnap) || (restoreFocus && prevFgWindowId)) {
      contextRestored = true
    }

    const batchCompleted = typeof batchRes?.completedItems === 'number' ? batchRes.completedItems : (batchRes?.ok ? items.length : 0)
    const batchDispatchedIdx = typeof batchRes?.dispatchedIndex === 'number' ? batchRes.dispatchedIndex : (batchRes?.dispatched ? 0 : -1)
    if (!batchRes?.ok) {
      const dispatched = Boolean(batchRes?.dispatched)
      const errMsg = String(batchRes?.message || '桌面投递批处理执行失败')
      return {
        ok: false,
        delivery: dispatched ? 'unknown' : 'not_delivered',
        retry: dispatched ? 'unsafe' : 'safe',
        code: String(batchRes?.code || 'DELIVER_BATCH_FAILED'),
        completedItems: batchCompleted,
        dispatchedIndex: batchDispatchedIdx,
        pasteVerified: typeof batchRes?.pasteVerified === 'number' ? batchRes.pasteVerified : undefined,
        pasteTimeouts: typeof batchRes?.pasteTimeouts === 'number' ? batchRes.pasteTimeouts : undefined,
        itemResults: buildBatchItemResults(items, batchCompleted, batchDispatchedIdx, false, errMsg),
        filteredWindows: selection.filtered,
        message: errMsg,
      }
    }

    // Check newly spawned popups for risk-control / logout signals
    const popupRisk = await scanPopupRisk(win.pid, knownWinIdsBefore, 'post')
    if (popupRisk.triggered) {
      return {
        ok: false,
        delivery: 'unknown',
        retry: 'unsafe',
        code: 'RISK_CONTROL_DETECTED',
        filteredWindows: selection.filtered,
        message: `发送后检测到客户端风控/掉线弹窗（命中: ${popupRisk.keyword} / ${popupRisk.code}），已触发冷却熔断，请人工核查`,
      }
    }

    if (!existsSync(beforeShot) || !existsSync(afterShot)) {
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'VISUAL_SCREENSHOT_MISSING',
        filteredWindows: selection.filtered,
        message: '发送后截图未生成，状态未核验（禁止自动重发）',
      }
    }

    // Compare messages region before vs after (9%..81% captures newest bubble above composer)
    const afterDims = pngDimensions(afterShot)
    const msgCrop = `${Math.round(afterDims.width * 0.24)},${Math.round(afterDims.height * 0.09)},${Math.max(80, Math.round(afterDims.width * 0.74))},${Math.max(80, Math.min(afterDims.height - Math.round(afterDims.height * 0.09), Math.round(afterDims.height * 0.72)))}`
    const [hBefore, hAfter] = await Promise.all([
      runHelper(['region-hash', beforeShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
      runHelper(['region-hash', afterShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
    ])
    if (hBefore?.sha256 && hAfter?.sha256 && hBefore.sha256 === hAfter.sha256) {
      const postUnchangedRisk = await scanFullShotForRisk(afterShot, afterDims, bounds)
      if (postUnchangedRisk.triggered) {
        return {
          ok: false,
          delivery: 'unknown',
          retry: 'unsafe',
          code: 'RISK_CONTROL_DETECTED',
          filteredWindows: selection.filtered,
          message: `发送后全窗补扫检测到风控/掉线弹窗（命中: ${postUnchangedRisk.keyword} / ${postUnchangedRisk.code}），已触发冷却熔断`,
        }
      }
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'VISUAL_STATE_UNCHANGED',
        filteredWindows: selection.filtered,
        message: `消息显示区画面未发生视觉变化（若客户端采用 Ctrl+Enter 发送，请加 --submit-key ctrl+return；排查前严禁重复重发）`,
      }
    }

    // Post-send header OCR confirmation + full-window risk fallback
    const postHeader = await readRegionOcr(afterShot, 'header', afterDims.width, afterDims.height, bounds, 2)
    const postRisk = detectRiskControlSignal(postHeader.text)
    if (postRisk.triggered) {
      return {
        ok: false,
        delivery: 'unknown',
        retry: 'unsafe',
        code: 'RISK_CONTROL_DETECTED',
        filteredWindows: selection.filtered,
        message: `发送后标题栏检测到风控/掉线信号（命中: ${postRisk.keyword} / ${postRisk.code}），已触发冷却熔断，请人工核查`,
      }
    }
    const postHeaderMatched = isStrictHeaderLineMatch(postHeader.text, opts.sessionName)
    if (shouldRunFullWindowRiskScan({ headerText: postHeader.text, navMatched: postHeaderMatched })) {
      const postFullRisk = await scanFullShotForRisk(afterShot, afterDims, bounds)
      if (postFullRisk.triggered) {
        return {
          ok: false,
          delivery: 'unknown',
          retry: 'unsafe',
          code: 'RISK_CONTROL_DETECTED',
          filteredWindows: selection.filtered,
          message: `发送后全窗补扫检测到风控/掉线信号（命中: ${postFullRisk.keyword} / ${postFullRisk.code}），已触发冷却熔断`,
        }
      }
    }
    if (!postHeaderMatched) {
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'CHAT_TARGET_UNVERIFIED',
        filteredWindows: selection.filtered,
        message: `发送后标题栏 (${postHeader.text}) 不再匹配 "${opts.sessionName}"，请人工核对`,
      }
    }

    let ocrVerifiedTextCount = 0
    const textItems = items.filter((it) => it.type === 'text' && it.text)
    if (textItems.length > 0) {
      try {
        const msgOcr = await readRegionOcr(afterShot, 'messages', afterDims.width, afterDims.height, bounds, 2)
        for (const t of textItems) {
          if (matchTextItemInMessageOcr(t.text || '', msgOcr.text)) {
            ocrVerifiedTextCount += 1
          }
        }
      } catch {
        // non-fatal; DB readback runs next
      }
    }

    let afterShotPath: string | undefined
    if (opts.saveAfterShot) {
      mkdirSync(dirname(opts.saveAfterShot), { recursive: true })
      copyFileSync(afterShot, opts.saveAfterShot)
      afterShotPath = opts.saveAfterShot
    }

    return {
      ok: true,
      delivery: 'executed_unverified',
      retry: 'unsafe',
      navigationMethod: navMethod,
      headerOcrText: postHeader.text,
      headerOcrMatched: true,
      ocrVerifiedTextCount,
      completedItems: batchCompleted,
      dispatchedIndex: batchDispatchedIdx,
      pasteVerified: typeof batchRes?.pasteVerified === 'number' ? batchRes.pasteVerified : undefined,
      pasteTimeouts: typeof batchRes?.pasteTimeouts === 'number' ? batchRes.pasteTimeouts : undefined,
      itemResults: buildBatchItemResults(items, batchCompleted, batchDispatchedIdx, true),
      filteredWindows: selection.filtered,
      ...(afterShotPath ? { afterShotPath } : {}),
    }
  } finally {
    await restoreSavedContextIfNeeded()
    removeDirQuietly(workDir)
  }
}
