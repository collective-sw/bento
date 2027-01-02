import Cocoa
let src = CGEventSource(stateID: .hidSystemState)
func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
  for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down)!; e.flags = flags; e.post(tap: .cghidEventTap); usleep(30000) }
  usleep(150000)
}
func type(_ text: String) {
  for c in text.utf16 { for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)!; e.flags = []; var u = c; e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u); e.post(tap: .cghidEventTap); usleep(12000) } }
}
func line(_ t: String) { type(t); key(36) }
func mouse(_ k: CGEventType, _ p: CGPoint) { CGEvent(mouseEventSource: src, mouseType: k, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap); usleep(80000) }
func click(_ p: CGPoint) { mouse(.mouseMoved, p); mouse(.leftMouseDown, p); mouse(.leftMouseUp, p); usleep(500000) }
func shot(_ n: String) { let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture"); p.arguments = ["-x", "mac-check/out/\(n).png"]; try! p.run(); p.waitUntilExit() }
func clip() -> String { NSPasteboard.general.string(forType: .string) ?? "" }
func attr(_ e: AXUIElement, _ n: String) -> CFTypeRef? { var v: CFTypeRef?; AXUIElementCopyAttributeValue(e, n as CFString, &v); return v }
func find(_ e: AXUIElement, _ name: String, _ depth: Int = 0) -> CGPoint? {
  if depth > 60 { return nil }
  for n in ["AXTitle", "AXDescription", "AXValue"] { if let t = attr(e, n) as? String, t == name, let p = attr(e, "AXPosition"), let s = attr(e, "AXSize") {
    var pt = CGPoint.zero, sz = CGSize.zero; AXValueGetValue(p as! AXValue, .cgPoint, &pt); AXValueGetValue(s as! AXValue, .cgSize, &sz)
    return CGPoint(x: pt.x + sz.width / 2, y: pt.y + sz.height / 2) } }
  for c in (attr(e, "AXChildren") as? [AXUIElement]) ?? [] { if let p = find(c, name, depth + 1) { return p } }
  return nil
}
let pid = pid_t(CommandLine.arguments[1])!
let app = AXUIElementCreateApplication(pid)
func press(_ name: String) {
  let windows = (attr(app, "AXWindows") as? [AXUIElement]) ?? []
  let p = windows.lazy.compactMap { find($0, name) }.first; print("press \(name): \(String(describing: p))"); if let p { click(p) } }
NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps]); sleep(2)
press("warm up the tree"); sleep(2)
shot("1-start")
let sampler = Process(); sampler.executableURL = URL(fileURLWithPath: "/usr/bin/sample"); sampler.arguments = ["\(pid)", "4", "-file", "mac-check/out/sample.txt"]; try! sampler.run(); usleep(700000)
key(50, .maskControl); for n in 1...6 { usleep(300000); shot("2-opened-\(n)") }; sampler.waitUntilExit()
line("echo \"$SHELL $TERM $LANG\"; pwd; shopt -q login_shell 2>/dev/null; [[ -o login ]] && echo login; sleep 60"); sleep(2)
key(8, .maskControl); sleep(1); line("echo after-interrupt"); sleep(1)
type("echo tab-completes /usr/li"); key(48); key(36); sleep(1); shot("3-typed")
NSPasteboard.general.clearContents(); NSPasteboard.general.setString("pasted-words", forType: .string)
type("echo "); key(9, .maskCommand); key(36); sleep(1)
key(0, .maskCommand); usleep(300000); key(8, .maskCommand); sleep(1); let all = clip()
print("copied has interrupt: \(all.contains("after-interrupt")), paste: \(all.contains("echo pasted-words")), login: \(all.contains("\nlogin"))")
print("--- copied\n\(all.prefix(1500))\n---"); shot("4-copied")
line("vi /tmp/mac.txt"); sleep(1); type("ihello"); key(53); line(":wq"); sleep(1); line("cat /tmp/mac.txt"); sleep(1); shot("5-vi")
press("New tab"); sleep(1); shot("6-menu"); key(53); sleep(1); line("echo after-escape"); sleep(1); shot("6b-escaped")
press("New tab"); sleep(1); key(125); key(125); key(36); sleep(2); shot("7-browser")
type("example.com"); key(36); sleep(4); shot("7b-page")
press("New tab"); sleep(1); key(125); key(36); sleep(2); line("echo second"); sleep(1); shot("8-second")
line("exit"); sleep(2); shot("9-exited")
key(50, .maskControl); sleep(1); shot("10-toggled"); key(50, .maskControl); sleep(1); shot("11-again")
