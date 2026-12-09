<!-- release-windows-install:v1 -->
## Install and restart on Windows (Tesseract Preview)

1. Download **Tesseract-Preview-windows-x64-setup.exe** from Assets, not the source ZIP. Check its SHA-256 against **SHA256SUMS.txt** before opening it. This build is an unsigned test installer, not the stable release. Use an account and device where you are allowed to run test software. Do not override managed device restrictions.
2. Install for the current Windows user and open **Tesseract Preview** from the Start Menu. It bundles Node.js; no terminal, global Node.js installation, or old shortcut is needed. This Preview starts with separate disposable data. Do not point it at your real data or connect your real Gemini, Calendar, or remote MCP accounts.
3. To restart the Preview, close its window and open **Tesseract Preview** again. It uses the local preview port `14320`; the default legacy port `4320` does not need to be stopped. If `14320` is occupied, the Preview refuses to take it over. Do not stop unidentified processes or turn off the existing Tesseract.
4. To remove the Preview, close it and choose **Tesseract Preview** in Windows Settings → Apps → Installed apps. Leave the original Tesseract, its shortcuts and its data alone. This installer does not migrate or roll back a real workspace.
<!-- /release-windows-install:v1 -->
