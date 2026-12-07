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

/**
 * Detect a connected VPN on macOS. Two independent signals: a VPN service
 * macOS lists as connected, or a default route that leaves through a tunnel
 * interface (which catches VPN apps that manage their own tunnel).
 */
export async function detectVpn(
  platform: string = process.platform,
  run: CommandRunner = defaultRunner
): Promise<VpnStatus> {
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
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return {
      looksLikeServer: true,
      detail: "Headless Linux host; Topstep requires orders to originate from a personal device",
    };
  }
  return { looksLikeServer: false, detail: "No sign of a server environment" };
}
