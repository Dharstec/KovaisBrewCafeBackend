# Sends a file of ESC/POS bytes to a Windows printer as a RAW job
# (no driver rendering), exactly as the POS built it.
#   powershell -File raw-print.ps1 -PrinterName "EPSON TM-T82X" -Path receipt.bin
param(
  [Parameter(Mandatory = $true)][string]$PrinterName,
  [Parameter(Mandatory = $true)][string]$Path
)
$ErrorActionPreference = 'Stop'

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

  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr hPrinter, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.drv", SetLastError = true)]
  static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

  public static void Send(string printerName, byte[] bytes) {
    IntPtr h;
    if (!OpenPrinter(printerName, out h, IntPtr.Zero))
      throw new Exception("Cannot open printer '" + printerName + "' (Windows error " + Marshal.GetLastWin32Error() + ")");
    try {
      DOCINFO di = new DOCINFO();
      di.pDocName = "Kovais Brew Cafe receipt";
      di.pDataType = "RAW";
      if (StartDocPrinter(h, 1, di) == 0)
        throw new Exception("The printer refused a RAW job (Windows error " + Marshal.GetLastWin32Error() + "). Use the printer's own (v3) driver or 'Generic / Text Only'.");
      try {
        if (!StartPagePrinter(h))
          throw new Exception("StartPagePrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
        int written;
        if (!WritePrinter(h, bytes, bytes.Length, out written) || written != bytes.Length)
          throw new Exception("WritePrinter failed (Windows error " + Marshal.GetLastWin32Error() + ")");
        EndPagePrinter(h);
      } finally {
        EndDocPrinter(h);
      }
    } finally {
      ClosePrinter(h);
    }
  }
}
"@

if (-not ('KbcRawPrinter' -as [type])) { Add-Type -TypeDefinition $source -Language CSharp }
$bytes = [System.IO.File]::ReadAllBytes($Path)
[KbcRawPrinter]::Send($PrinterName, $bytes)
Write-Output 'ok'
