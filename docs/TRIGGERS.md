# Auto-Pack Triggers (No Background Daemon)

Session Shuttle intentionally does not ship a background daemon. If you want automatic encrypted session packing when you step away from your desk, use your OS's native scheduler or session-lock hook.

Always pass `encrypt_to_contact` so bundles written to `~/.shuttle/outbox/` remain ciphertext-only.

## Windows 11 (Task Scheduler)

1. Open **Task Scheduler** → **Create Task...**
2. Under **Triggers**, click **New...** and choose **On workstation lock** (for your user account).
3. Under **Actions**, choose **Start a program**:
   - **Program/script**: `node.exe`
   - **Add arguments**:
     ```text
     -e "import('file:///C:/path/to/Session-Shuttle/session-shuttle/src/core.mjs').then(m => m.packSession({ agent: 'opencode', project_dir: 'C:\\Users\\dev\\repo', encrypt_to_contact: 'phone', note: 'auto-pack on lock' }))"
     ```
4. Optionally enable **Run only when user is logged on** and save.

## macOS (`launchd`)

Create `~/Library/LaunchAgents/com.shuttle.autopack.plist` to run periodically (e.g. every 15 minutes):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.shuttle.autopack</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>-e</string>
    <string>import('/path/to/Session-Shuttle/session-shuttle/src/core.mjs').then(m => m.packSession({ agent: 'claude-code', project_dir: '/path/to/repo', encrypt_to_contact: 'phone' }))</string>
  </array>
  <key>StartInterval</key>
  <integer>900</integer>
</dict>
</plist>
```

Load it with:
```bash
launchctl load ~/Library/LaunchAgents/com.shuttle.autopack.plist
```

## Linux (`systemd` user service + `logind`)

Create `~/.local/bin/shuttle-on-lock.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail

dbus-monitor --system "type='signal',interface='org.freedesktop.login1.Session',member='Lock'" |
while read -r line; do
  if [[ "$line" == *"member=Lock"* ]]; then
    node -e "import('/path/to/Session-Shuttle/session-shuttle/src/core.mjs').then(m => m.packSession({ agent: 'opencode', project_dir: '/path/to/repo', encrypt_to_contact: 'phone' }))"
  fi
done
```

Make it executable (`chmod +x ~/.local/bin/shuttle-on-lock.sh`) and run it from a `~/.config/systemd/user/shuttle-lock.service` unit.
