import { execFile } from "node:child_process";
import { platform } from "node:os";

/** Open a URL in the default browser (best-effort; never throws). */
export function openBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const os = platform();
    let cmd: string;
    let args: string[];
    if (os === "darwin") {
      cmd = "open";
      args = [url];
    } else if (os === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    execFile(cmd, args, { windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}
