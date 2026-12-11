import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import jsQR from "jsqr";
import {
  DeviceSchema,
  EventSchema,
  MisroutedPeerSchema,
  NetworkInterfaceSchema,
  PairingSchema,
  RemoteAccessSchema,
  type Device,
  type Event,
  type RemoteAccess,
} from "@aven/protocol";
import { RemoteAccessSettings, ago, bindChoices, formatCode, isTailscaleAddress, rangeSpan, routeWarning, type RemoteAccessClient } from "./RemoteAccessSettings.js";
import { qrMatrix } from "./qr.js";

const NOW = 1_800_000_000_000;

/** An in-memory host daemon for the remote access calls. */
class FakeAccess implements RemoteAccessClient {
  ra: RemoteAccess = create(RemoteAccessSchema, {
    interfaces: [
      create(NetworkInterfaceSchema, { name: "en0", addresses: ["192.168.1.20"] }),
      create(NetworkInterfaceSchema, { name: "tailscale0", addresses: ["100.101.102.103"], isTailscale: true, tailscaleAddresses: ["100.101.102.103"] }),
    ],
  });
  devices: Device[] = [create(DeviceSchema, { id: "dev_1", name: "Old tablet", lastSeenUnixMs: BigInt(NOW - 3 * 3600_000), lastAddress: "100.90.1.1:51234" })];
  sets: Parameters<RemoteAccessClient["setRemoteAccess"]>[0][] = [];
  revoked: string[] = [];
  listener: ((e: Event) => void) | null = null;
  pairings = 0;

  gets: { recheckRoutes?: boolean }[] = [];
  getRemoteAccess = async (opts: { recheckRoutes?: boolean } = {}) => {
    this.gets.push(opts);
    return this.ra;
  };
  setRemoteAccess = async (req: Parameters<RemoteAccessClient["setRemoteAccess"]>[0]) => {
    this.sets.push(req);
    const ts = isTailscaleAddress(this.ra.interfaces, req.bindAddress ?? "");
    if (req.enabled && !ts && !req.allowNonTailscale) {
      if (this.ra.enabled && this.ra.allowNonTailscale && this.ra.bindAddress === req.bindAddress)
        throw new Error(`remote access is on at ${req.bindAddress}, which is not a Tailscale address; pick a Tailscale address or turn remote access off first`);
      throw new Error(`${req.bindAddress} is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it`);
    }
    this.ra = create(RemoteAccessSchema, {
      ...this.ra,
      allowNonTailscale: !!req.allowNonTailscale,
      enabled: !!req.enabled,
      bindAddress: req.bindAddress ?? "",
      port: req.port ?? 0,
      urls: req.enabled ? [`http://${req.bindAddress}:${req.port}/`] : [],
    });
    return this.ra;
  };
  createPairing = async () => {
    this.pairings++;
    return create(PairingSchema, {
      code: `ABCD234${this.pairings}`,
      url: `${this.ra.urls[0]}pair#secret-${this.pairings}`,
      expiresAtUnixMs: BigInt(NOW + 5 * 60_000),
    });
  };
  listed = 0;
  listDevices = async () => {
    this.listed++;
    return this.devices;
  };
  revokeDevice = async (id: string) => {
    this.revoked.push(id);
    this.devices = this.devices.filter((d) => d.id !== id);
  };
  watchEvents = ((cb: (e: Event) => void) => {
    this.listener = cb;
    return { cancel: () => (this.listener = null), done: new Promise<void>(() => {}) };
  }) as RemoteAccessClient["watchEvents"];

  pairDevice(name: string) {
    const d = create(DeviceSchema, { id: `dev_${name}`, name, lastSeenUnixMs: BigInt(NOW), lastAddress: "100.64.0.7:40000" });
    this.devices = [...this.devices, d];
    this.listener?.(create(EventSchema, { kind: { case: "devicePaired", value: d } }));
  }
}

/** Decodes a QR matrix the way a phone camera would. */
function decode(m: boolean[][]): string | undefined {
  const scale = 4;
  const border = 4;
  const n = (m.length + 2 * border) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  m.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++)
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + border) * scale + dy) * n + (x + border) * scale + dx) * 4;
          px[i] = px[i + 1] = px[i + 2] = 0;
        }
    }),
  );
  return jsQR(px, n, n)?.data;
}

describe("RemoteAccessSettings", () => {
  it("offers only Tailscale addresses by default and enables on the chosen one", async () => {
    const fake = new FakeAccess();
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    const select = (await screen.findByLabelText("Interface")) as HTMLSelectElement;
    const options = within(select).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["100.101.102.103 — tailscale0 (Tailscale)"]);
    expect(select.value).toBe("100.101.102.103");
    expect((screen.getByLabelText("Allow a non-Tailscale address") as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(/unencrypted HTTP/)).toBeNull();
    expect(screen.getByRole("button", { name: "Pair a device" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByLabelText("Allow paired devices to connect"));
    await screen.findByText("http://100.101.102.103:7420/");
    expect(fake.sets).toEqual([{ enabled: true, bindAddress: "100.101.102.103", port: 7420, allowNonTailscale: false }]);

    // Changing the port while on needs Apply.
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "7500" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("http://100.101.102.103:7500/");
    expect(fake.sets[1]).toEqual({ enabled: true, bindAddress: "100.101.102.103", port: 7500, allowNonTailscale: false });
  });

  it("offers other addresses, marked unencrypted, after the opt-in and its warning", async () => {
    const fake = new FakeAccess();
    await fake.setRemoteAccess({ enabled: true, bindAddress: "100.101.102.103", port: 7420 });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    const select = (await screen.findByLabelText("Interface")) as HTMLSelectElement;

    fireEvent.click(screen.getByLabelText("Allow a non-Tailscale address"));
    const warning = await screen.findByText(/unencrypted HTTP/);
    expect(warning.textContent).toContain("never on shared Wi-Fi");
    expect(select.getAttribute("aria-describedby")).toBe(warning.id);
    // Saved at once, with the stored address and port.
    expect(fake.sets.at(-1)).toEqual({ enabled: true, bindAddress: "100.101.102.103", port: 7420, allowNonTailscale: true });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "100.101.102.103 — tailscale0 (Tailscale)",
      "192.168.1.20 — en0 (unencrypted)",
    ]);

    fireEvent.change(select, { target: { value: "192.168.1.20" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("http://192.168.1.20:7420/");
    expect(fake.sets.at(-1)).toEqual({ enabled: true, bindAddress: "192.168.1.20", port: 7420, allowNonTailscale: true });

    // The pairing view repeats the warning off Tailscale.
    fireEvent.click(screen.getByRole("button", { name: "Pair a device" }));
    await screen.findByLabelText("Pairing code");
    expect(screen.getByText("Not a Tailscale address: this code travels unencrypted. Pair only over a VPN you trust.")).toBeTruthy();

    // Turning the opt-in off under that listener: the daemon refuses, the
    // switch stays on and its error shows.
    fireEvent.click(screen.getByLabelText("Allow a non-Tailscale address"));
    expect((await screen.findByRole("alert")).textContent).toContain("pick a Tailscale address or turn remote access off first");
    expect((screen.getByLabelText("Allow a non-Tailscale address") as HTMLInputElement).checked).toBe(true);
  });

  it("shows no pairing warning on a Tailscale address", async () => {
    const fake = new FakeAccess();
    await fake.setRemoteAccess({ enabled: true, bindAddress: "100.101.102.103", port: 7420 });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pair a device" }));
    await screen.findByLabelText("Pairing code");
    expect(screen.queryByText(/Not a Tailscale address/)).toBeNull();
  });

  it("says plainly when there is no Tailscale address", async () => {
    const fake = new FakeAccess();
    fake.ra = create(RemoteAccessSchema, { interfaces: [create(NetworkInterfaceSchema, { name: "en0", addresses: ["192.168.1.20"] })] });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    const select = (await screen.findByLabelText("Interface")) as HTMLSelectElement;
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["No Tailscale address found"]);
    expect(screen.getByText(/This computer has no Tailscale address. Install Tailscale/)).toBeTruthy();
    expect((screen.getByLabelText("Allow paired devices to connect") as HTMLInputElement).disabled).toBe(true);
  });

  it("shows the daemon's refusal of a non-Tailscale address", async () => {
    const fake = new FakeAccess();
    // An older client's choice, stored while remote access was off.
    fake.ra = create(RemoteAccessSchema, { ...fake.ra, bindAddress: "192.168.1.20", port: 7420, enabled: true, error: "192.168.1.20 is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it" });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    expect((await screen.findByRole("status")).textContent).toContain("is not a Tailscale address");
    const select = screen.getByLabelText("Interface") as HTMLSelectElement;
    expect(select.value).toBe("192.168.1.20");
    // Re-saving it without the opt-in: the daemon's error shows.
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "7500" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect((await screen.findByRole("alert")).textContent).toBe("192.168.1.20 is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it");
  });

  it("shows the daemon's listener error and call errors", async () => {
    const fake = new FakeAccess();
    fake.ra = create(RemoteAccessSchema, { ...fake.ra, enabled: true, bindAddress: "100.101.102.103", port: 7420, error: "100.101.102.103 is not an address of this machine right now (is the VPN up?)" });
    fake.setRemoteAccess = async () => {
      throw new Error("bad port 70000");
    };
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    expect((await screen.findByRole("status")).textContent).toContain("is the VPN up?");
    fireEvent.click(screen.getByLabelText("Allow paired devices to connect"));
    expect((await screen.findByRole("alert")).textContent).toBe("bad port 70000");
  });

  it("pairs with a QR code and a code that counts down, and closes when the device pairs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = new FakeAccess();
      await fake.setRemoteAccess({ enabled: true, bindAddress: "100.101.102.103", port: 7420 });
      let t = NOW;
      render(<RemoteAccessSettings client={fake} now={() => t} />);
      fireEvent.click(await screen.findByRole("button", { name: "Pair a device" }));

      const qr = await screen.findByRole("img", { name: "Pairing QR code" });
      expect(qr.querySelector("path")?.getAttribute("d")).toMatch(/^M4 4h1/);
      expect(decode(qrMatrix("http://100.101.102.103:7420/pair#secret-1"))).toBe("http://100.101.102.103:7420/pair#secret-1");
      expect(screen.getByLabelText("Pairing code").textContent).toBe("ABCD-2341");
      // The ticking countdown is not a live region (read out every second).
      expect(screen.getByText("Expires in 5:00").closest("[aria-live], [role=status]")).toBeNull();

      t = NOW + 61_000;
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText("Expires in 3:59")).toBeTruthy();
      t = NOW + 5 * 60_000;
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByRole("status").textContent).toBe("This code expired.");
      fireEvent.click(screen.getByRole("button", { name: "New code" }));
      t = NOW;
      await waitFor(() => expect(screen.getByLabelText("Pairing code").textContent).toBe("ABCD-2342"));

      act(() => fake.pairDevice("Pixel"));
      await screen.findByText("Paired “Pixel”.");
      expect(screen.queryByRole("img", { name: "Pairing QR code" })).toBeNull();
      expect(await screen.findByText("Pixel")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists devices and revokes them", async () => {
    const fake = new FakeAccess();
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    const row = (await screen.findByText("Old tablet")).closest("tr")!;
    expect(within(row).getByText("3 h ago")).toBeTruthy();
    expect(within(row).getByText("100.90.1.1:51234")).toBeTruthy();
    const trigger = within(row).getByRole("button", { name: "Revoke Old tablet" });
    fireEvent.click(trigger);
    // An inline confirm, nothing revoked yet; Cancel has focus.
    const confirm = screen.getByRole("group", { name: "Revoke Old tablet" });
    expect(within(confirm).getByText("Revoke Old tablet? It must pair again.")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(fake.revoked).toEqual([]);

    // Cancel closes it and hands focus back to Revoke; so does Escape.
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Revoke Old tablet" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Revoke Old tablet" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(fake.revoked).toEqual([]);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Revoke device" }));
    await screen.findByText("No paired devices.");
    expect(fake.revoked).toEqual(["dev_1"]);
    // The confirm went with the row: focus lands on the Devices heading, not the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Devices" })));
  });

  it("moves focus to the next device's Revoke after a revoke", async () => {
    const fake = new FakeAccess();
    await fake.setRemoteAccess({ enabled: true, bindAddress: "100.101.102.103", port: 7420 });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    await screen.findByText("Old tablet");
    act(() => fake.pairDevice("Pixel"));
    await screen.findByText("Pixel");
    fireEvent.click(screen.getByRole("button", { name: "Revoke Old tablet" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke device" }));
    await waitFor(() => expect(screen.queryByText("Old tablet")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Revoke Pixel" })));
  });

  it("drops the paired note when that device is revoked or no longer listed", async () => {
    const fake = new FakeAccess();
    await fake.setRemoteAccess({ enabled: true, bindAddress: "100.101.102.103", port: 7420 });
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    await screen.findByText("Old tablet");

    act(() => fake.pairDevice("Pixel"));
    await screen.findByText("Paired “Pixel”.");
    fireEvent.click(screen.getByRole("button", { name: "Revoke Old tablet" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke device" }));
    await waitFor(() => expect(screen.queryByText("Old tablet")).toBeNull());
    expect(screen.getByText("Paired “Pixel”.")).toBeTruthy(); // another device's revoke keeps it

    fireEvent.click(screen.getByRole("button", { name: "Revoke Pixel" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke device" }));
    await screen.findByText("No paired devices.");
    expect(screen.queryByText(/Paired “/)).toBeNull();
    expect(fake.revoked).toEqual(["dev_1", "dev_Pixel"]);
    const listed = fake.listed;

    // A pairing whose device is gone by the time the list reloads (revoked
    // from another client): the list wins.
    act(() => fake.listener?.(create(EventSchema, { kind: { case: "devicePaired", value: create(DeviceSchema, { id: "dev_gone", name: "Gone" }) } })));
    await waitFor(() => expect(fake.listed).toBeGreaterThan(listed));
    expect(screen.getByText("No paired devices.")).toBeTruthy();
    expect(screen.queryByText(/Paired “/)).toBeNull();
  });

  it("formats", () => {
    expect(formatCode("ABCDEFGH")).toBe("ABCD-EFGH");
    expect(ago(0, NOW)).toBe("never");
    expect(ago(NOW - 5 * 60_000, NOW)).toBe("5 min ago");
    expect(bindChoices([])).toEqual([]);
    // Only the addresses the daemon marks; a range alone says nothing.
    expect(isTailscaleAddress([], "100.64.0.1")).toBe(false);
    expect(isTailscaleAddress([], "fd7a:115c:a1e0::9")).toBe(false);
    // An older daemon marks whole interfaces.
    expect(isTailscaleAddress([create(NetworkInterfaceSchema, { name: "tailscale0", addresses: ["10.7.0.2"], isTailscale: true })], "10.7.0.2")).toBe(true);
  });

  it("marks addresses, not interfaces, and puts Tailscale IPv4 first (WARP beside Tailscale on a Mac)", () => {
    const ifs = [
      create(NetworkInterfaceSchema, { name: "utun0", addresses: ["100.96.0.39", "2606:4700:cf1:1000::27"] }),
      create(NetworkInterfaceSchema, {
        name: "utun7",
        addresses: ["100.66.254.69", "fd7a:115c:a1e0::f501:febf"],
        isTailscale: true,
        tailscaleAddresses: ["fd7a:115c:a1e0::f501:febf", "100.66.254.69"],
      }),
      create(NetworkInterfaceSchema, { name: "en0", addresses: ["fd00::5", "192.168.1.20"] }),
    ];
    expect(bindChoices(ifs).map((c) => c.label)).toEqual(["100.66.254.69 — utun7 (Tailscale)", "fd7a:115c:a1e0::f501:febf — utun7 (Tailscale)"]);
    expect(bindChoices(ifs, true).map((c) => c.address)).toEqual([
      "100.66.254.69",
      "fd7a:115c:a1e0::f501:febf",
      "100.96.0.39",
      "192.168.1.20",
      "2606:4700:cf1:1000::27",
      "fd00::5",
    ]);
    expect(isTailscaleAddress(ifs, "100.96.0.39")).toBe(false);
    expect(isTailscaleAddress(ifs, "100.66.254.69")).toBe(true);
  });

  it("encodes long IPv6 pairing URLs that phones can read", () => {
    const url = "http://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]:7420/pair#" + "x".repeat(43);
    expect(decode(qrMatrix(url))).toBe(url);
  });

  describe("route warning", () => {
    const peer = (name: string, address: string, vpn = "Cloudflare WARP") =>
      create(MisroutedPeerSchema, { name, address, interface: "utun0", vpn, vpnRange: vpn ? "100.96.0.0/12" : "", os: "iOS" });
    const listening = (fake: FakeAccess, peers: ReturnType<typeof peer>[]) => {
      fake.ra = create(RemoteAccessSchema, { ...fake.ra, enabled: true, bindAddress: "100.101.102.103", port: 7420, urls: ["http://100.101.102.103:7420/"], misroutedPeers: peers });
    };

    it("says which device another VPN takes, and what to change, under the Interface row", async () => {
      const fake = new FakeAccess();
      listening(fake, [peer("iPhone", "100.101.2.3")]);
      render(<RemoteAccessSettings client={fake} now={() => NOW} />);
      const line = await screen.findByText(/^Replies to iPhone/);
      expect(line.textContent).toBe("Replies to iPhone (100.101.2.3) go through utun0 (Cloudflare WARP), not Tailscale, so it can’t connect.");
      const block = line.parentElement!;
      expect(block.className).toContain("warn-text");
      expect(block.textContent).toContain(
        "Give iPhone a Tailscale address outside 100.96\u2060–\u2060100.111 (Tailscale admin console › Machines › Edit machine IPv4), or exclude 100.64.0.0/10 from Cloudflare WARP.",
      );
      // The picker it concerns points at it; Settings asked for a fresh check.
      expect(screen.getByLabelText("Interface").getAttribute("aria-describedby")).toBe(block.id);
      expect(fake.gets).toEqual([{ recheckRoutes: true }]);
    });

    it("lists at most three devices, then how many more", () => {
      const lines = routeWarning(["a", "b", "c", "d", "e"].map((n, i) => peer(n, `100.101.2.${i}`)));
      expect(lines).toHaveLength(5);
      expect(lines[3]).toBe("And 2 more.");
      expect(lines[4]).toMatch(/^Give those devices Tailscale addresses outside 100\.96⁠–⁠100\.111/);
    });

    it("names no VPN it does not know", () => {
      const [line, fix] = routeWarning([peer("laptop", "100.70.1.2", "")]);
      expect(line).toBe("Replies to laptop (100.70.1.2) go through utun0, not Tailscale, so it can’t connect.");
      expect(fix).toMatch(/^Another VPN or route on this computer claims that address\./);
    });

    it("shows nothing when every route is Tailscale's", async () => {
      const fake = new FakeAccess();
      listening(fake, []);
      render(<RemoteAccessSettings client={fake} now={() => NOW} />);
      await screen.findByText("http://100.101.102.103:7420/");
      expect(screen.queryByText(/^Replies to/)).toBeNull();
      expect(screen.getByLabelText("Interface").getAttribute("aria-describedby")).toBeNull();
    });

    it("spans an IPv4 range the way a person reads it", () => {
      expect(rangeSpan("100.96.0.0/12")).toBe("100.96\u2060–\u2060100.111");
      expect(rangeSpan("100.64.0.0/10")).toBe("100.64\u2060–\u2060100.127");
      expect(rangeSpan("10.0.0.0/8")).toBe("10.0.0.0/8");
    });
  });
});
