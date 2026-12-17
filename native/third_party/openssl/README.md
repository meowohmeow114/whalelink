# OpenSSL runtime DLLs

Windows builds use OpenSSL 1.1.x only for `wss://` (Qt 5.15 loads it at runtime).
The DLL binaries are not committed to this repository.

To enable `wss://`, place these files in this directory before running
`native/scripts/build-windows.ps1`:

- `libssl-1_1-x64.dll`
- `libcrypto-1_1-x64.dll`

`ws://` works without them. Keep the OpenSSL license applicable to the
redistributed DLLs (see `LICENSE.txt`).
