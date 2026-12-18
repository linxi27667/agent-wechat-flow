import { createHash } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { removeDirQuietly, removeFileQuietly } from '../utils/quietFs.js'
import type { SendDeliveryState, SendItem, SendRetrySafety } from './send.js'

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
  private static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);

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
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const byte VK_BACK = 0x08;
  private const byte VK_RETURN = 0x0D;
  private const byte VK_CONTROL = 0x11;
  private const byte VK_MENU = 0x12;
  private const byte VK_ESCAPE = 0x1B;
  private const int VK_LBUTTON = 0x01;
  private const int VK_RBUTTON = 0x02;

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
          + ",\"title\":\"" + JsonEscape(title) + "\""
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

  private static int RunFocus(string hwndRaw, string pidRaw) {
    IntPtr hwnd;
    if (!TryParseWindowHandle(hwndRaw, out hwnd)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"message\":\"Window handle is no longer valid\"}");
      return 1;
    }
    uint ownerPid = 0;
    uint targetTid = GetWindowThreadProcessId(hwnd, out ownerPid);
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

    if (IsIconic(hwnd)) {
      ShowWindowAsync(hwnd, SW_RESTORE);
      Thread.Sleep(120);
    } else {
      ShowWindowAsync(hwnd, SW_SHOW);
    }

    RECT wRect;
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

    if (GetForegroundWindow() != hwnd) {
      AllowSetForegroundWindow(-1);
      uint curTid = GetCurrentThreadId();
      IntPtr fg = GetForegroundWindow();
      uint fgPid = 0;
      uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
      bool attFg = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
      bool attTarget = targetTid != 0 && targetTid != curTid && targetTid != fgTid && AttachThreadInput(curTid, targetTid, true);
      try {
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
      } finally {
        if (attTarget) AttachThreadInput(curTid, targetTid, false);
        if (attFg) AttachThreadInput(curTid, fgTid, false);
      }
      for (int i = 0; i < 4 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(20);

      if (GetForegroundWindow() != hwnd) {
        SendVkInput(VK_MENU, false);
        Thread.Sleep(12);
        SendVkInput(VK_MENU, true);
        Thread.Sleep(12);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        for (int i = 0; i < 8 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(25);
      }

      if (GetForegroundWindow() != hwnd) {
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        for (int i = 0; i < 6 && GetForegroundWindow() != hwnd; i++) Thread.Sleep(20);
      }
    }

    bool focused = GetForegroundWindow() == hwnd;
    GetWindowRect(hwnd, out wRect);
    Console.Out.WriteLine(
      "{\"ok\":true,\"focused\":" + (focused ? "true" : "false")
      + ",\"bounds\":{\"x\":" + wRect.Left + ",\"y\":" + wRect.Top
      + ",\"width\":" + Math.Max(1, wRect.Right - wRect.Left)
      + ",\"height\":" + Math.Max(1, wRect.Bottom - wRect.Top) + "}}"
    );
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

  private static void CaptureWindowToPng(IntPtr hwnd, string outPng) {
    RECT rc;
    if (!GetWindowRect(hwnd, out rc)) throw new InvalidOperationException("GetWindowRect failed");
    int w = Math.Max(1, rc.Right - rc.Left);
    int h = Math.Max(1, rc.Bottom - rc.Top);
    string dir = Path.GetDirectoryName(outPng);
    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);

    using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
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
      bmp.Save(outPng, ImageFormat.Png);
    }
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
            Console.Out.WriteLine("{\"ok\":true,\"sha256\":\"" + hex.ToString() + "\",\"width\":" + cropW + ",\"height\":" + cropH + "}");
          }
        } finally {
          cropBmp.UnlockBits(bd);
        }
      }
    }
    return 0;
  }

  private static void PerformClickWithGuard(int x, int y, bool restoreCursor, int humanGuardMs, int settleMs) {
    if (humanGuardMs > 0) {
      if (humanGuardMs > 10000) humanGuardMs = 10000;
      var sw = Stopwatch.StartNew();
      POINT p0;
      GetCursorPos(out p0);
      Thread.Sleep(Math.Min(20, humanGuardMs));
      while (sw.ElapsedMilliseconds < humanGuardMs) {
        POINT pNow;
        GetCursorPos(out pNow);
        bool moving = Math.Abs(pNow.X - p0.X) > 6 || Math.Abs(pNow.Y - p0.Y) > 6;
        bool btnDown = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0 || (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0;
        if (!moving && !btnDown) break;
        p0 = pNow;
        int slice = (int)Math.Min(60, Math.Max(15, humanGuardMs - sw.ElapsedMilliseconds));
        Thread.Sleep(slice);
      }
    }

    POINT saved;
    GetCursorPos(out saved);
    SetCursorPos(x, y);
    Thread.Sleep(4);
    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
    Thread.Sleep(12);
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    if (settleMs > 0) Thread.Sleep(settleMs);
    if (restoreCursor) SetCursorPos(saved.X, saved.Y);
  }

  private static int RunClickRestore(int x, int y, int restore, int guardMs, int settleMs) {
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"DESKTOP_SANDBOX_ISOLATED\",\"message\":\"Click requires WinSta0\\\\Default\"}");
      return 1;
    }
    PerformClickWithGuard(x, y, restore != 0, Math.Max(0, guardMs), Math.Max(0, Math.Min(500, settleMs)));
    Console.Out.WriteLine("{\"ok\":true}");
    return 0;
  }

  private static int RunWheel(int x, int y, int dy) {
    POINT saved;
    GetCursorPos(out saved);
    SetCursorPos(x, y);
    Thread.Sleep(5);
    mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(dy * 120)), UIntPtr.Zero);
    Thread.Sleep(20);
    SetCursorPos(saved.X, saved.Y);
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
        PerformClickWithGuard(chevCx, chevCy, true, 0, 12);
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
    PerformClickWithGuard(cx, cy, true, 0, 18);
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

  private static void SendChord(ushort modVk, ushort keyVk) {
    if (modVk != 0) {
      SendVkInput(modVk, false);
      Thread.Sleep(16);
    }
    SendVkInput(keyVk, false);
    Thread.Sleep(24);
    SendVkInput(keyVk, true);
    if (modVk != 0) {
      Thread.Sleep(16);
      SendVkInput(modVk, true);
    }
  }

  private static void SendKeyCombo(string combo) {
    string norm = (combo ?? "").Trim().ToLowerInvariant();
    if (norm == "ctrl+f") { SendChord(VK_CONTROL, 0x46); return; }
    if (norm == "ctrl+a") { SendChord(VK_CONTROL, 0x41); return; }
    if (norm == "ctrl+v") { SendChord(VK_CONTROL, 0x56); return; }
    if (norm == "ctrl+return" || norm == "ctrl+enter") { SendChord(VK_CONTROL, VK_RETURN); return; }
    if (norm == "return" || norm == "enter") { SendChord(0, VK_RETURN); return; }
    if (norm == "escape" || norm == "esc") { SendChord(0, VK_ESCAPE); return; }
    if (norm == "backspace") { SendChord(0, VK_BACK); return; }
    throw new ArgumentException("Unsupported key combo: " + combo);
  }

  private static int RunDeliverBatch() {
    string desktopName;
    if (!IsInteractiveDefaultDesktop(out desktopName)) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"DESKTOP_SANDBOX_ISOLATED\",\"dispatched\":false,\"message\":\"Desktop delivery requires WinSta0\\\\Default\"}");
      return 1;
    }
    Console.InputEncoding = new UTF8Encoding(false);
    string all = Console.In.ReadToEnd();
    string[] lines = all.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
    bool dispatched = false;
    try {
      foreach (string line in lines) {
        string[] parts = line.Split('\t');
        string op = parts[0].Trim();
        if (op == "GUARD") {
          IntPtr hwnd;
          if (!TryParseWindowHandle(parts[1], out hwnd)) {
            Console.Out.WriteLine("{\"ok\":false,\"code\":\"WINDOW_NOT_FOUND\",\"dispatched\":" + (dispatched ? "true" : "false") + ",\"message\":\"Target window closed mid-batch\"}");
            return 1;
          }
          if (GetForegroundWindow() != hwnd) {
            Console.Out.WriteLine("{\"ok\":false,\"code\":\"FOREGROUND_LOST\",\"dispatched\":" + (dispatched ? "true" : "false") + ",\"message\":\"Target chat window lost foreground focus before step\"}");
            return 1;
          }
        } else if (op == "CLICK") {
          int cx = int.Parse(parts[1], CultureInfo.InvariantCulture);
          int cy = int.Parse(parts[2], CultureInfo.InvariantCulture);
          bool restore = parts.Length > 3 && parts[3] == "1";
          int guardMs = parts.Length > 4 ? int.Parse(parts[4], CultureInfo.InvariantCulture) : 0;
          int settleMs = parts.Length > 5 ? int.Parse(parts[5], CultureInfo.InvariantCulture) : 18;
          PerformClickWithGuard(cx, cy, restore, guardMs, settleMs);
        } else if (op == "CLIP_TEXT_B64") {
          byte[] bytes = Convert.FromBase64String(parts[1]);
          string text = Encoding.UTF8.GetString(bytes);
          SetClipboardTextRetry(text);
        } else if (op == "CLIP_IMAGE") {
          SetClipboardImageRetry(parts[1]);
        } else if (op == "CLIP_FILE") {
          SetClipboardFileRetry(parts[1]);
        } else if (op == "MARK_DISPATCH") {
          dispatched = true;
        } else if (op == "KEY") {
          SendKeyCombo(parts[1]);
        } else if (op == "WAIT") {
          int ms = int.Parse(parts[1], CultureInfo.InvariantCulture);
          if (ms > 0) Thread.Sleep(Math.Min(10000, ms));
        } else if (op == "SHOT") {
          IntPtr hwnd;
          if (!TryParseWindowHandle(parts[1], out hwnd)) throw new InvalidOperationException("Invalid window handle for SHOT");
          CaptureWindowToPng(hwnd, parts[2]);
        } else if (op == "CLIP_CLEAR") {
          ClearClipboardQuietly();
        } else {
          throw new ArgumentException("Unknown batch opcode: " + op);
        }
      }
      Console.Out.WriteLine("{\"ok\":true,\"steps\":" + lines.Length.ToString(CultureInfo.InvariantCulture) + "}");
      return 0;
    } catch (Exception ex) {
      Console.Out.WriteLine(
        "{\"ok\":false,\"code\":\"DELIVER_BATCH_FAILED\",\"dispatched\":"
        + (dispatched ? "true" : "false")
        + ",\"message\":\"" + JsonEscape(ex.Message) + "\"}"
      );
      return 1;
    } finally {
      ClearClipboardQuietly();
    }
  }

  [STAThread]
  public static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try { SetProcessDPIAware(); } catch {}
    if (args.Length == 0) {
      Console.Out.WriteLine("{\"ok\":false,\"code\":\"INVALID_ARGS\",\"message\":\"Subcommand required\"}");
      return 1;
    }
    try {
      string sub = args[0];
      if (sub == "env") return RunEnv();
      if (sub == "list-windows") return RunListWindows(args.Length >= 2 ? args[1] : "");
      if (sub == "focus") return RunFocus(args[1], args.Length >= 3 ? args[2] : "0");
      if (sub == "screenshot") return RunScreenshot(args[1], args[2]);
      if (sub == "ocr") return RunOcr(args[1], args.Length >= 3 ? args[2] : "auto", args.Length >= 4 ? args[3] : "-", args.Length >= 5 ? int.Parse(args[4], CultureInfo.InvariantCulture) : 2);
      if (sub == "region-hash") return RunRegionHash(args[1], args.Length >= 3 ? args[2] : "-");
      if (sub == "click-restore") return RunClickRestore(int.Parse(args[1], CultureInfo.InvariantCulture), int.Parse(args[2], CultureInfo.InvariantCulture), args.Length >= 4 ? int.Parse(args[3], CultureInfo.InvariantCulture) : 1, args.Length >= 5 ? int.Parse(args[4], CultureInfo.InvariantCulture) : 0, args.Length >= 6 ? int.Parse(args[5], CultureInfo.InvariantCulture) : 18);
      if (sub == "wheel") return RunWheel(int.Parse(args[1], CultureInfo.InvariantCulture), int.Parse(args[2], CultureInfo.InvariantCulture), int.Parse(args[3], CultureInfo.InvariantCulture));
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
        copyFileSync(tempExe, targetExe)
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
  const exe = ensureNativeDesktopHelper()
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

export async function runNativeDesktopEnv(): Promise<{
  ok: boolean
  sessionId?: number
  isInteractiveDefaultDesktop?: boolean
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
  const normLine = normalizeOcrText(rawLines[0] || lineText || '')
  const normNeedle = normalizeOcrText(sessionName || '')
  const needleCanon = canonicalOcrKey(normNeedle)
  if (!needleCanon) return false
  if (normLine === normNeedle) return true
  if (normLine.startsWith(normNeedle)) {
    const ch = normLine[normNeedle.length]
    if (!ch || /[\s(（\[【\-—|·•:：@0-9]/.test(ch)) return true
  }
  const stem = normLine.replace(/\s*[(（\[【]\s*\d+\s*[)）\]】]\s*$/, '').trim()
  const stemCanon = canonicalOcrKey(stem)
  if (stemCanon === needleCanon) return true
  if (stemCanon.startsWith(needleCanon)) {
    const ch = stemCanon[needleCanon.length]
    if (!ch || /[(（\[【\-—|·•:：@0-9]/.test(ch)) return true
  }
  if (
    needleCanon.length >= 4 &&
    needleCanon.length <= 8 &&
    stemCanon.length === needleCanon.length &&
    stemCanon[0] === needleCanon[0] &&
    levenshtein(stemCanon, needleCanon) <= 1
  ) {
    return true
  }
  return false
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
  const maxDist = needleCanon.length <= 3 ? 0 : needleCanon.length <= 8 ? 1 : Math.floor(needleCanon.length * 0.15)
  const hits: OcrMatchHit[] = []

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
    const lineCanon = canonicalOcrKey(text)
    if (!lineCanon) continue
    let dist = Infinity
    if (lineCanon.includes(needleCanon)) {
      dist = 0
    } else if (maxDist > 0 && Math.abs(lineCanon.length - needleCanon.length) <= maxDist) {
      const d = levenshtein(lineCanon, needleCanon)
      if (d <= maxDist) dist = d
    }
    if (dist > maxDist) continue
    const rect = { x: line.x, y: line.y, width: line.width, height: line.height }
    hits.push({
      lineText: text,
      matchedText: text,
      distance: dist,
      imageRect: rect,
      center: toScreen(rect),
    })
  }
  hits.sort((a, b) => (a.distance - b.distance) || (a.imageRect.y - b.imageRect.y))
  return hits
}

interface AppPreset {
  exeCsv: string
  auxTitles: string[]
  trayIncludes: string[]
  trayExcludes: string[]
}

const APP_PRESETS: Record<'wechat' | 'wecom', AppPreset> = {
  wechat: {
    exeCsv: 'Weixin.exe,WeChat.exe',
    auxTitles: ['图片查看', '视频', '朋友圈', '小程序', '公众号', 'QQ邮箱', 'QQ 邮箱'],
    trayIncludes: ['微信', 'wechat', 'weixin'],
    trayExcludes: ['企业微信'],
  },
  wecom: {
    exeCsv: 'WXWork.exe',
    auxTitles: ['智能助理', '预览', '图片查看', '视频', '微文档'],
    trayIncludes: ['企业微信', 'wecom', 'wxwork'],
    trayExcludes: [],
  },
}

interface WinInfo {
  windowId: string
  pid: number
  exeName: string
  title: string
  minimized: boolean
  foreground: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

function pickMainWindow(windows: WinInfo[], preset: AppPreset): WinInfo | null {
  const valid = windows.filter((w) => {
    if (preset.auxTitles.some((sub) => (w.title || '').includes(sub))) return false
    if (w.minimized) return true
    return w.bounds.width >= 420 && w.bounds.height >= 320
  })
  if (valid.length === 0) return null
  valid.sort((a, b) => {
    if (a.foreground !== b.foreground) return a.foreground ? -1 : 1
    if (a.minimized !== b.minimized) return a.minimized ? 1 : -1
    return (b.bounds.width * b.bounds.height) - (a.bounds.width * a.bounds.height)
  })
  return valid[0]
}

async function readRegionOcr(
  shotPath: string,
  region: 'header' | 'sidebar' | 'messages' | 'searchDropdown',
  imgW: number,
  imgH: number,
  bounds: { x: number; y: number; width: number; height: number },
  scale = 2,
): Promise<{ text: string; lines: OcrLine[]; hitsFor?: (q: string) => OcrMatchHit[] }> {
  let crop = '-'
  if (region === 'header') {
    const cx = Math.round(imgW * 0.24)
    const cw = Math.max(1, imgW - cx)
    const ch = Math.max(52, Math.min(140, Math.round(imgH * 0.16)))
    crop = `${cx},0,${cw},${ch}`
  } else if (region === 'sidebar') {
    const cw = Math.max(80, Math.round(imgW * 0.36))
    crop = `0,0,${cw},${imgH}`
  } else if (region === 'searchDropdown') {
    const cy = Math.round(imgH * 0.08)
    const cw = Math.max(80, Math.round(imgW * 0.46))
    const ch = Math.max(80, Math.round(imgH * 0.78))
    crop = `0,${cy},${cw},${ch}`
  } else if (region === 'messages') {
    const cx = Math.round(imgW * 0.24)
    const cy = Math.round(imgH * 0.10)
    const cw = Math.max(80, imgW - cx)
    const ch = Math.max(80, Math.round(imgH * 0.66))
    crop = `${cx},${cy},${cw},${ch}`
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
  delivery: SendDeliveryState
  retry: SendRetrySafety
  navigationMethod?: string
  headerOcrText?: string
  headerOcrMatched?: boolean
  ocrVerifiedTextCount?: number
  afterShotPath?: string
  code?: string
  message?: string
}

export async function nativeOpenOrSendChat(opts: {
  source: 'wechat' | 'wecom'
  sessionName: string
  navigateOnly?: boolean
  items?: SendItem[]
  navigationMode?: 'auto' | 'keyboard_first'
  submitKey?: 'return' | 'ctrl+return'
  humanGuardMs?: number
  restoreCursor?: boolean
  saveAfterShot?: string
}): Promise<NativeDesktopResult> {
  const preset = APP_PRESETS[opts.source]
  const workDir = mkdtempSync(join(tmpdir(), 'im-native-send-'))

  try {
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
    let win = pickMainWindow(Array.isArray(listRes?.windows) ? listRes.windows : [], preset)
    if (!win) {
      await runHelper(['tray-activate', preset.trayIncludes.join(','), preset.trayExcludes.join(',') || '-'], { timeoutMs: 10_000 }).catch(() => null)
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 300))
        listRes = await runHelper(['list-windows', preset.exeCsv], { timeoutMs: 8000 })
        win = pickMainWindow(Array.isArray(listRes?.windows) ? listRes.windows : [], preset)
        if (win) break
      }
    }
    if (!win) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'WINDOW_NOT_FOUND',
        message: `未发现已登录的${opts.source === 'wecom' ? '企业微信' : '微信'}主窗口，请先确认客户端处于登录状态`,
      }
    }

    let focusRes = await runHelper(['focus', win.windowId, String(win.pid)], { timeoutMs: 10_000 })
    if (focusRes?.ok && !focusRes.focused) {
      await new Promise((r) => setTimeout(r, 140))
      focusRes = await runHelper(['focus', win.windowId, String(win.pid)], { timeoutMs: 10_000 })
    }
    if (!focusRes?.ok || !focusRes.focused) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'DESKTOP_FOCUS_FAILED',
        message: '未能将目标聊天窗口置为前台，已中止操作以防误投',
      }
    }
    const bounds = focusRes.bounds || win.bounds
    const windowId = win.windowId

    // 1. Initial window check
    const shot0 = join(workDir, 'session-initial.png')
    await runHelper(['screenshot', windowId, shot0], { timeoutMs: 10_000 })
    let dims = pngDimensions(shot0)
    const header0 = await readRegionOcr(shot0, 'header', dims.width, dims.height, bounds, 2)

    let navMethod = ''
    let navMatched = isStrictHeaderLineMatch(header0.text, opts.sessionName)
    let navShot = shot0
    let lastHeaderText = header0.text

    if (navMatched) {
      navMethod = 'already_active'
    }

    // 2. Visible sidebar click (unless keyboard_first)
    let searchBarPoint: { x: number; y: number } = {
      x: bounds.x + Math.round(bounds.width * 0.18),
      y: bounds.y + Math.max(42, Math.round(bounds.height * 0.08)),
    }
    const sbOcr = await readRegionOcr(shot0, 'sidebar', dims.width, dims.height, bounds, 2)
    const searchLabelHit = sbOcr.hitsFor?.('搜索').find((h) => h.imageRect.y < Math.round(dims.height * 0.16))
    if (searchLabelHit) {
      searchBarPoint = searchLabelHit.center
    }
    if (!navMatched && opts.navigationMode !== 'keyboard_first') {
      const minY = Math.min(54, Math.round(dims.height * 0.08))
      const sbHit = sbOcr.hitsFor?.(opts.sessionName).find((h) => h.imageRect.y >= minY)
      if (sbHit) {
        await runHelper([
          'click-restore',
          String(sbHit.center.x),
          String(sbHit.center.y),
          opts.restoreCursor ? '1' : '0',
          String(opts.humanGuardMs ?? 0),
          '20',
        ], { timeoutMs: 15_000 })
        await new Promise((r) => setTimeout(r, 240))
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
    }

    // 3. Click search box (+ Ctrl+A) + paste sessionName -> dropdown click -> Enter fallback
    if (!navMatched) {
      const searchShot = join(workDir, 'session-search.png')
      const b64Name = Buffer.from(opts.sessionName, 'utf8').toString('base64')
      const restoreFlagNav = opts.restoreCursor ? '1' : '0'
      const searchBatch = [
        `GUARD\t${windowId}`,
        `CLICK\t${searchBarPoint.x}\t${searchBarPoint.y}\t${restoreFlagNav}\t0\t35`,
        `KEY\tctrl+a`,
        `WAIT\t60`,
        `KEY\tbackspace`,
        `WAIT\t60`,
        `CLIP_TEXT_B64\t${b64Name}`,
        `KEY\tctrl+v`,
        `WAIT\t500`,
        `SHOT\t${windowId}\t${searchShot}`,
        `CLIP_CLEAR`,
      ].join('\n')
      const sbRes = await runHelper(['deliver-batch'], { stdinText: searchBatch, timeoutMs: 20_000 })
      if (sbRes?.ok && existsSync(searchShot)) {
        navShot = searchShot
        dims = pngDimensions(searchShot)
        if (opts.navigationMode !== 'keyboard_first') {
          const dropOcr = await readRegionOcr(searchShot, 'searchDropdown', dims.width, dims.height, bounds, 2)
          const minDropY = Math.min(82, Math.round(dims.height * 0.11))
          const dropHit = dropOcr.hitsFor?.(opts.sessionName).find((h) => h.imageRect.y >= minDropY)
          if (dropHit) {
            await runHelper([
              'click-restore',
              String(dropHit.center.x),
              String(dropHit.center.y),
              opts.restoreCursor ? '1' : '0',
              '0',
              '20',
            ], { timeoutMs: 10_000 })
            await new Promise((r) => setTimeout(r, 260))
            const shotDrop = join(workDir, 'session-after-drop.png')
            await runHelper(['screenshot', windowId, shotDrop], { timeoutMs: 10_000 })
            dims = pngDimensions(shotDrop)
            const hDrop = await readRegionOcr(shotDrop, 'header', dims.width, dims.height, bounds, 2)
            lastHeaderText = hDrop.text
            navShot = shotDrop
            if (isStrictHeaderLineMatch(hDrop.text, opts.sessionName)) {
              navMatched = true
              navMethod = 'search_dropdown_click'
            }
          }
        }

        if (!navMatched) {
          const shotEnter = join(workDir, 'session-after-enter.png')
          const enterBatch = [
            `GUARD\t${windowId}`,
            `KEY\treturn`,
            `WAIT\t340`,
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
              navMethod = 'search_enter'
            }
          }
        }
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
        ...(afterShotPath ? { afterShotPath } : {}),
      }
    }

    if (!navMatched) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'CHAT_TARGET_UNVERIFIED',
        message: `窗口顶部标题 OCR (${lastHeaderText || '空'}) 未能匹配 "${opts.sessionName}"，已拦截发送（未粘贴任何消息）`,
      }
    }

    const items = opts.items || []
    if (items.length === 0) {
      return {
        ok: false,
        delivery: 'not_delivered',
        retry: 'safe',
        code: 'INVALID_ARGS',
        message: '缺少待发送消息内容',
      }
    }

    // 4. Atomic delivery batch into verified active chat composer
    const beforeShot = join(workDir, 'before-delivery.png')
    const afterShot = join(workDir, 'after-delivery.png')
    const compX = Math.round(bounds.x + bounds.width * 0.62)
    const compY = Math.round(bounds.y + bounds.height * 0.85)
    const submitCombo = opts.submitKey === 'ctrl+return' ? 'ctrl+return' : 'return'
    const restoreFlag = opts.restoreCursor ? '1' : '0'
    const guardMs = Math.max(0, Math.min(10_000, Math.round(opts.humanGuardMs ?? 0)))

    const lines: string[] = [
      `GUARD\t${windowId}`,
      `SHOT\t${windowId}\t${beforeShot}`,
      `CLICK\t${compX}\t${compY}\t${restoreFlag}\t${guardMs}\t30`,
    ]

    for (const it of items) {
      lines.push(`GUARD\t${windowId}`)
      lines.push('MARK_DISPATCH')
      if (it.type === 'text') {
        const b64 = Buffer.from(it.text || '', 'utf8').toString('base64')
        lines.push(`CLIP_TEXT_B64\t${b64}`)
      } else if (it.type === 'image' && it.path) {
        lines.push(`CLIP_IMAGE\t${resolve(it.path)}`)
      } else if (it.path) {
        lines.push(`CLIP_FILE\t${resolve(it.path)}`)
      }
      lines.push('KEY\tctrl+v')
      lines.push(`WAIT\t${it.type === 'text' ? 75 : 220}`)
      lines.push(`KEY\t${submitCombo}`)
      lines.push(`WAIT\t${it.type === 'text' ? 140 : 240}`)
    }
    lines.push(`SHOT\t${windowId}\t${afterShot}`)
    lines.push('CLIP_CLEAR')

    const batchRes = await runHelper(['deliver-batch'], {
      stdinText: lines.join('\n'),
      timeoutMs: 60_000,
    })

    if (!batchRes?.ok) {
      const dispatched = Boolean(batchRes?.dispatched)
      return {
        ok: false,
        delivery: dispatched ? 'unknown' : 'not_delivered',
        retry: dispatched ? 'unsafe' : 'safe',
        code: String(batchRes?.code || 'DELIVER_BATCH_FAILED'),
        message: String(batchRes?.message || '桌面投递批处理执行失败'),
      }
    }

    if (!existsSync(beforeShot) || !existsSync(afterShot)) {
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'VISUAL_SCREENSHOT_MISSING',
        message: '发送后截图未生成，状态未核验（禁止自动重发）',
      }
    }

    // Compare messages region before vs after
    const afterDims = pngDimensions(afterShot)
    const msgCrop = `${Math.round(afterDims.width * 0.24)},${Math.round(afterDims.height * 0.10)},${Math.max(80, Math.round(afterDims.width * 0.74))},${Math.max(80, Math.round(afterDims.height * 0.66))}`
    const [hBefore, hAfter] = await Promise.all([
      runHelper(['region-hash', beforeShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
      runHelper(['region-hash', afterShot, msgCrop], { timeoutMs: 10_000 }).catch(() => null),
    ])
    if (hBefore?.sha256 && hAfter?.sha256 && hBefore.sha256 === hAfter.sha256) {
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'VISUAL_STATE_UNCHANGED',
        message: `消息显示区画面未发生视觉变化（若客户端采用 Ctrl+Enter 发送，请加 --submit-key ctrl+return；排查前严禁重复重发）`,
      }
    }

    // Post-send header OCR confirmation
    const postHeader = await readRegionOcr(afterShot, 'header', afterDims.width, afterDims.height, bounds, 2)
    if (!isStrictHeaderLineMatch(postHeader.text, opts.sessionName)) {
      return {
        ok: false,
        delivery: 'executed_unverified',
        retry: 'unsafe',
        code: 'CHAT_TARGET_UNVERIFIED',
        message: `发送后标题栏 (${postHeader.text}) 不再匹配 "${opts.sessionName}"，请人工核对`,
      }
    }

    let ocrVerifiedTextCount = 0
    const textItems = items.filter((it) => it.type === 'text' && it.text)
    if (textItems.length > 0) {
      try {
        const msgOcr = await readRegionOcr(afterShot, 'messages', afterDims.width, afterDims.height, bounds, 2)
        const compactMsg = canonicalOcrKey(msgOcr.text)
        for (const t of textItems) {
          const needle = canonicalOcrKey((t.text || '').slice(0, 14))
          if (needle.length >= 2 && compactMsg.includes(needle.slice(0, Math.min(6, needle.length)))) {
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
      ...(afterShotPath ? { afterShotPath } : {}),
    }
  } finally {
    removeDirQuietly(workDir)
  }
}
