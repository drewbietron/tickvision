/**
 * Compliance checks that depend on the machine the engine runs on.
 *
 * Topstep's Terms of Use (section 28): "Using any VPN or VPS on Accounts is
 * strictly prohibited and may result in account termination and forfeiture
 * of profits." All trading must originate from the trader's own device. The
 * engine therefore checks for a connected VPN before sending live orders.
 */

export interface VpnStatus {
  active: boolean;
  detail: string;
  /** False when the check itself could not run */
  checked: boolean;
}

export type CommandRunner = (cmd: string[]) => Promise<{ ok: boolean; stdout: string }>;

const defaultRunner: CommandRunner = async (cmd) => {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), 4000);
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    clearTimeout(timer);
    return { ok: code === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
};

/** VPN services that macOS reports as connected. */
export function parseScutil(output: string): string[] {
  const names: string[] = [];
  for (const line of output.split("\n")) {
    if (!/\(Connected\)/i.test(line)) continue;
    const name = /"([^"]+)"/.exec(line);
    names.push(name?.[1] ?? "unnamed VPN service");
  }
  return names;
}

/** The network interface carrying the default route. */
export function parseDefaultInterface(output: string): string | null {
  const m = /interface:\s*(\S+)/.exec(output);
  return m?.[1] ?? null;
}

/** Interface name prefixes used by tunnels. */
const TUNNEL = /^(utun|tun|tap|ppp|ipsec|wg)\d*/i;

/** The interface named on a Linux default route ("default via … dev wlan0 …"). */
export function parseLinuxDefaultInterface(output: string): string | null {
  const m = /^default\b.*?\bdev\s+(\S+)/m.exec(output);
  return m?.[1] ?? null;
}

/** Windows network adapters that are up and look like VPN tunnels. */
const WINDOWS_VPN = /vpn|tap-|wintun|wireguard|nordlynx|tunnel|openvpn|anyconnect|fortinet|globalprotect/i;

const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

/**
 * Detect a connected VPN. On macOS: a VPN service the system lists as
 * connected, or a default route that leaves through a tunnel interface (which
 * catches VPN apps that manage their own tunnel). On Linux: the default
 * route's interface. Under WSL the Linux side cannot see a VPN running on
 * Windows, so Windows is asked for its adapters too.
 */
export async function detectVpn(
  platform: string = process.platform,
  run: CommandRunner = defaultRunner,
  env: Record<string, string | undefined> = process.env
): Promise<VpnStatus> {
  if (platform === "linux") return detectVpnLinux(run, Boolean(env.WSL_DISTRO_NAME));
  if (platform !== "darwin") {
    return {
      active: false,
      checked: false,
      detail: `VPN detection is not implemented for ${platform}`,
    };
  }

  const [services, route] = await Promise.all([
    run(["/usr/sbin/scutil", "--nc", "list"]),
    run(["/sbin/route", "-n", "get", "default"]),
  ]);
  if (!services.ok && !route.ok) {
    return { active: false, checked: false, detail: "VPN check could not run" };
  }

  const connected = services.ok ? parseScutil(services.stdout) : [];
  if (connected.length > 0) {
    return {
      active: true,
      checked: true,
      detail: `VPN connected: ${connected.join(", ")}`,
    };
  }

  const iface = route.ok ? parseDefaultInterface(route.stdout) : null;
  if (iface && TUNNEL.test(iface)) {
    return {
      active: true,
      checked: true,
      detail: `Internet traffic is routed through a tunnel (${iface})`,
    };
  }

  return { active: false, checked: true, detail: "No VPN detected" };
}

async function detectVpnLinux(run: CommandRunner, wsl: boolean): Promise<VpnStatus> {
  const route = await run(["ip", "route", "show", "default"]);
  const iface = route.ok ? parseLinuxDefaultInterface(route.stdout) : null;
  if (iface && TUNNEL.test(iface)) {
    return { active: true, checked: true, detail: `Internet traffic is routed through a tunnel (${iface})` };
  }
  if (!wsl) {
    return route.ok
      ? { active: false, checked: true, detail: "No VPN detected" }
      : { active: false, checked: false, detail: "VPN check could not run" };
  }
  const win = await run([
    POWERSHELL,
    "-NoProfile",
    "-Command",
    "Get-NetAdapter | Where-Object Status -eq 'Up' | ForEach-Object { $_.Name + ' | ' + $_.InterfaceDescription }",
  ]);
  if (!win.ok) {
    return { active: false, checked: false, detail: "VPN check could not reach Windows from WSL" };
  }
  const tunnels = win.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && WINDOWS_VPN.test(l));
  if (tunnels.length > 0) {
    return { active: true, checked: true, detail: `VPN adapter up on Windows: ${tunnels[0]!.split(" | ")[0]}` };
  }
  return { active: false, checked: true, detail: "No VPN detected" };
}

export interface HostStatus {
  /** Signs that this machine is a rented server rather than a personal device */
  looksLikeServer: boolean;
  detail: string;
}

/**
 * Heuristic check for cloud or virtual hosts. It cannot prove a machine is a
 * personal device; it catches the obvious mistake of deploying to a server.
 */
export function detectHost(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env
): HostStatus {
  // Only variables that a hosting platform sets inside its own runtime.
  // Settings like AWS_REGION or GOOGLE_CLOUD_PROJECT are left out on purpose:
  // developers set those on their own laptops to use cloud tools.
  const markers = [
    "AWS_EXECUTION_ENV",
    "AWS_LAMBDA_FUNCTION_NAME",
    "ECS_CONTAINER_METADATA_URI",
    "K_SERVICE",
    "KUBERNETES_SERVICE_HOST",
    "FLY_APP_NAME",
    "RAILWAY_ENVIRONMENT",
    "RENDER",
    "DYNO",
    "VERCEL",
    "CODESPACES",
  ].filter((k) => env[k]);

  if (markers.length > 0) {
    return {
      looksLikeServer: true,
      detail: `Cloud environment detected (${markers.join(", ")})`,
    };
  }
  // WSL runs on a Windows desktop, so its lack of a display is no sign of a server.
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME) {
    return {
      looksLikeServer: true,
      detail: "Headless Linux host; Topstep requires orders to originate from a personal device",
    };
  }
  return { looksLikeServer: false, detail: "No sign of a server environment" };
}
