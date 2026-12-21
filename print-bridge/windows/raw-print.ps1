# Sends a file of ESC/POS bytes to a Windows printer as a RAW job
# (no driver rendering), exactly as the POS built it.
#   powershell -File raw-print.ps1 -PrinterName "EPSON TM-T82X" -Path receipt.bin
param(
  [Parameter(Mandatory = $true)][string]$PrinterName,
  [Parameter(Mandatory = $true)][string]$Path
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$source = @"
using System;
using System.Runtime.InteropServices;

public static class KbcRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }

  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "GetPrinterW", ExactSpelling = true, SetLastError = true)]
  static extern bool GetPrinter(IntPtr hPrinter, uint level, out uint status, uint size, out uint needed);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr hPrinter, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool AbortPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

  // PRINTER_INFO_6 is one DWORD. Some USB drivers provide no status.
  static void CheckQueue(IntPtr h, string name) {
    uint status, needed;
    if (!GetPrinter(h, 6, out status, sizeof(uint), out needed)) return;
    if ((status & 0x01) != 0) throw new Exception(name + " is paused. Resume its Windows print queue.");
    if ((status & 0x80) != 0) throw new Exception(name + " is offline. Check power and the USB cable.");
    if ((status & 0x08) != 0) throw new Exception(name + " reports a paper jam.");
    if ((status & 0x10) != 0) throw new Exception(name + " is out of paper.");
    if ((status & 0x400000) != 0) throw new Exception("Close the paper cover on " + name + ".");
    if ((status & 0x02) != 0) throw new Exception("Windows reports an error on " + name + ". Check its print queue.");
  }

  public static void Send(string printerName, byte[] bytes) {
    IntPtr h;
    if (!OpenPrinter(printerName, out h, IntPtr.Zero))
      throw new Exception("Cannot open printer '" + printerName + "' (Windows error " + Marshal.GetLastWin32Error() + ")");
    try {
      CheckQueue(h, printerName);
      DOCINFO di = new DOCINFO();
      di.pDocName = "Kovais Brew Cafe receipt";
      di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0)
        throw new Exception("The printer refused a RAW job (Windows error " + Marshal.GetLastWin32Error() + "). Check the receipt printer driver and USB port.");
      try {
        if (!StartPagePrinter(h))
          throw new Exception("StartPagePrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
        int written;
        if (!WritePrinter(h, bytes, bytes.Length, out written))
          throw new Exception("WritePrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
        if (written != bytes.Length)
          throw new Exception("Windows accepted only " + written + " of " + bytes.Length + " receipt bytes.");
        if (!EndPagePrinter(h))
          throw new Exception("EndPagePrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
        if (!EndDocPrinter(h))
          throw new Exception("EndDocPrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
      } catch {
        // Never submit a partial receipt by ending the job after a failure.
        AbortPrinter(h);
        throw;
      }
    } finally {
      ClosePrinter(h);
    }
  }
}
"@

try {
  if (-not ('KbcRawPrinter' -as [type])) { Add-Type -TypeDefinition $source -Language CSharp }
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  [KbcRawPrinter]::Send($PrinterName, $bytes)
  Write-Output 'ok'
} catch {
  [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
  exit 1
}
