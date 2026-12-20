# Print Bridge

Prints POS receipts straight to the receipt printer: no print dialog, no
blank paper, no paid software. It runs on the billing computer, next to
the browser.

```
POS page (Chrome) ──ESC/POS bytes──▶ Print Bridge (127.0.0.1:9123) ──▶ LAN printer (TCP 9100)
                                                                   └─▶ USB printer (Windows spooler / CUPS, RAW)
```

The POS builds the receipt as ESC/POS commands (the printer's own
language), so the text is printed by the printer's font: sharp, full
width, and cut automatically. The bridge only passes those bytes on.

Needs: Node.js 18 or newer (free, <https://nodejs.org>, LTS version).
No other installs.

## Windows billing PC

1. Install Node.js LTS.
2. Copy this `print-bridge` folder to the PC, for example `C:\KovaisPrintBridge`.
3. Double-click `windows\install-startup.bat`.
   The bridge starts in the background now and every time Windows starts.
4. In Chrome open <http://127.0.0.1:9123/health>; it should show `"ok": true`.
5. In the POS: **Settings → Printer**, choose **Print Bridge**, press
   **Check**, pick the printer, press **Test print**.
   The first time, Chrome asks to allow the site to access devices on the
   local network: choose **Allow**.

To stop it: `windows\uninstall-startup.bat`. To run it in a window
instead (to watch the log): `windows\start-bridge.bat`.

### Which printer connection?

* **LAN / Ethernet printer (recommended).** Give the printer a fixed IP
  address (printer self-test page shows it; set a DHCP reservation on the
  router). In POS settings choose *Network printer* and enter the IP,
  port `9100`. Fastest and most reliable, and several tills can share it.
* **USB printer.** Install the maker's Windows driver, then choose the
  printer by name in POS settings. If Windows refuses RAW jobs, the
  driver is a "v4" driver: install the maker's older (v3) driver or the
  built-in *Generic / Text Only* driver on the same USB port.

## macOS / Linux

```
cd print-bridge
node bridge.js --list   # shows installed printers
node bridge.js          # start
```

USB printers print through CUPS (`lp -o raw`).

## Android tablet

Android does not need the bridge: install **RawBT** from the Play Store,
connect the printer (USB, Bluetooth or LAN) inside RawBT, and choose
**RawBT** under POS Settings → Printer.

## Settings

Environment variables or a `bridge.config.json` beside `bridge.js`
(see `bridge.config.example.json`):

| Setting | Default | Meaning |
|---|---|---|
| `PORT` / `port` | `9123` | Local port (only reachable from this computer) |
| `ALLOWED_ORIGINS` / `allowedOrigins` | the POS site and `http://localhost:4200` | Web pages allowed to print |
| `TOKEN` / `token` | empty | Optional secret; enter the same value in POS printer settings |

## Safety

* Listens on `127.0.0.1` only: other computers cannot use it.
* Only the allowed web origins can talk to it.
* Network printing only to local-network addresses (10.x, 172.16-31.x,
  192.168.x, link-local), never the internet.

## Test

```
npm test
```
