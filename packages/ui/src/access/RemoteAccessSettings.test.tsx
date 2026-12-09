import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import jsQR from "jsqr";
import {
  DeviceSchema,
  EventSchema,
  NetworkInterfaceSchema,
  PairingSchema,
  RemoteAccessSchema,
  type Device,
  type Event,
  type RemoteAccess,
  type SetRemoteAccessRequest,
} from "@aven/protocol";
import { RemoteAccessSettings, ago, bindChoices, formatCode, type RemoteAccessClient } from "./RemoteAccessSettings.js";
import { qrMatrix } from "./qr.js";

const NOW = 1_800_000_000_000;

/** An in-memory host daemon for the remote access calls. */
class FakeAccess implements RemoteAccessClient {
  ra: RemoteAccess = create(RemoteAccessSchema, {
    interfaces: [
      create(NetworkInterfaceSchema, { name: "en0", addresses: ["192.168.1.20"] }),
      create(NetworkInterfaceSchema, { name: "tailscale0", addresses: ["100.101.102.103"], isTailscale: true }),
    ],
  });
  devices: Device[] = [create(DeviceSchema, { id: "dev_1", name: "Old tablet", lastSeenUnixMs: BigInt(NOW - 3 * 3600_000), lastAddress: "100.90.1.1:51234" })];
  sets: Partial<SetRemoteAccessRequest>[] = [];
  revoked: string[] = [];
  listener: ((e: Event) => void) | null = null;
  pairings = 0;

  getRemoteAccess = async () => this.ra;
  setRemoteAccess = async (req: Partial<SetRemoteAccessRequest>) => {
    this.sets.push(req);
    this.ra = create(RemoteAccessSchema, {
      ...this.ra,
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
  it("offers Tailscale interfaces first and enables on the chosen one", async () => {
    const fake = new FakeAccess();
    render(<RemoteAccessSettings client={fake} now={() => NOW} />);
    const select = (await screen.findByLabelText("Interface")) as HTMLSelectElement;
    const options = within(select).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["100.101.102.103 — tailscale0 (Tailscale)", "192.168.1.20 — en0"]);
    expect(select.value).toBe("100.101.102.103");
    expect(screen.getByRole("button", { name: "Pair a device" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByLabelText("Allow paired devices to connect"));
    await screen.findByText("http://100.101.102.103:7420/");
    expect(fake.sets).toEqual([{ enabled: true, bindAddress: "100.101.102.103", port: 7420 }]);

    // Changing the interface while on needs Apply.
    fireEvent.change(select, { target: { value: "192.168.1.20" } });
    fireEvent.change(screen.getByLabelText("Port"), { target: { value: "7500" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await screen.findByText("http://192.168.1.20:7500/");
    expect(fake.sets[1]).toEqual({ enabled: true, bindAddress: "192.168.1.20", port: 7500 });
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
      expect(screen.getByText("Expires in 5:00")).toBeTruthy();

      t = NOW + 61_000;
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText("Expires in 3:59")).toBeTruthy();
      t = NOW + 5 * 60_000;
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByText("This code expired.")).toBeTruthy();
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
  });

  it("encodes long IPv6 pairing URLs that phones can read", () => {
    const url = "http://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]:7420/pair#" + "x".repeat(43);
    expect(decode(qrMatrix(url))).toBe(url);
  });
});
