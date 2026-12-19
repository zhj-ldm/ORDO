using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Reflection;
using System.Text;

// ORDO 轻量 Windows 运行器：单个 exe = 本启动器 + 追加的 zip 负载（renderer + doc.ordo）+ 16 字节尾标记。
// 运行时把负载解到 %TEMP%\ordo-<长度>，用系统自带的 Edge / Chrome 以 --app 模式打开（file:// + 允许本地文件访问）。
class Program {
  static void Main(string[] args) {
    try {
      string self = Assembly.GetExecutingAssembly().Location;
      byte[] all = File.ReadAllBytes(self);
      if (all.Length < 32) return;
      string magic = Encoding.ASCII.GetString(all, all.Length - 16, 8);
      if (magic != "ORDOPAY1") return;
      long len = BitConverter.ToInt64(all, all.Length - 8);
      if (len <= 0 || len > all.Length - 16) return;
      int start = (int)(all.Length - 16 - len);
      string dir = Path.Combine(Path.GetTempPath(), "ordo-" + len.ToString("x"));
      string marker = Path.Combine(dir, ".ready");
      string html = Path.Combine(dir, "renderer", "index.html");
      if (!File.Exists(marker) || !File.Exists(html)) {
        if (Directory.Exists(dir)) { try { Directory.Delete(dir, true); } catch {} }
        Directory.CreateDirectory(dir);
        string zipPath = Path.Combine(dir, "payload.zip");
        using (var fs = new FileStream(zipPath, FileMode.Create)) fs.Write(all, start, (int)len);
        ZipFile.ExtractToDirectory(zipPath, dir);
        try { File.Delete(zipPath); } catch {}
        File.WriteAllText(marker, "1");
      }
      string url = new Uri(html).AbsoluteUri;
      string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
      string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
      string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
      string[] candidates = {
        Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"),
        Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"),
        Path.Combine(local, @"Google\Chrome\Application\chrome.exe"),
        Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"),
        Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"),
      };
      string browser = null;
      foreach (var c in candidates) { if (File.Exists(c)) { browser = c; break; } }
      string arg = "--app=\"" + url + "\" --allow-file-access-from-files --window-size=1440,920";
      if (browser != null) {
        Process.Start(new ProcessStartInfo(browser, arg) { UseShellExecute = false });
      } else {
        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
      }
    } catch (Exception e) {
      try {
        string log = Path.Combine(Path.GetTempPath(), "ordo-viewer-error.log");
        File.WriteAllText(log, e.ToString());
      } catch {}
    }
  }
}
