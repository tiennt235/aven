import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import {
  EventSchema,
  TelegramGroupSchema,
  TelegramPairingSchema,
  TelegramState,
  TelegramStatusSchema,
  TelegramUserSchema,
  type Event,
  type TelegramStatus,
} from "@aven/protocol";
import { TelegramSettings, TOKEN_RE, stateLine, type TelegramClient } from "./TelegramSettings.js";

const NOW = 1_800_000_000_000;
const TOKEN = "123456789:" + "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";

/** An in-memory daemon for the Telegram calls. */
class FakeTelegram implements TelegramClient {
  st: TelegramStatus = create(TelegramStatusSchema, { state: TelegramState.OFF });
  tokens: string[] = [];
  settings: { enabled: boolean; notificationsOnly: boolean; notificationsOff?: boolean; repliesOff?: boolean }[] = [];
  cancelled: string[] = [];
  unpaired: bigint[] = [];
  listener: ((e: Event) => void) | null = null;

  getTelegram = async () => this.st;
  setTelegramToken = async (token: string) => {
    this.tokens.push(token);
    if (token === "") return (this.st = create(TelegramStatusSchema, { state: TelegramState.OFF }));
    if (token.endsWith("x")) throw new Error("Telegram does not know this token. Copy it again from @BotFather.");
    return (this.st = create(TelegramStatusSchema, { tokenSet: true, botUsername: "box_bot", enabled: true, state: TelegramState.RUNNING }));
  };
  setTelegramSettings = async (s: { enabled: boolean; notificationsOnly: boolean; notificationsOff?: boolean; repliesOff?: boolean }) => {
    this.settings.push(s);
    return (this.st = create(TelegramStatusSchema, { ...this.st, ...s, error: "", state: s.enabled ? TelegramState.RUNNING : TelegramState.OFF }));
  };
  createTelegramPairing = async () =>
    create(TelegramPairingSchema, { code: "K7QM2X9P", link: "https://t.me/box_bot?start=K7QM2X9P", expiresAtUnixMs: BigInt(NOW + 5 * 60_000), botUsername: "box_bot" });
  cancelTelegramPairing = async (code: string) => {
    this.cancelled.push(code);
  };
  unpairTelegram = async (id: bigint) => {
    this.unpaired.push(id);
    this.st = create(TelegramStatusSchema, { ...this.st, user: undefined, group: undefined });
  };
  watchEvents = ((cb: (e: Event) => void) => {
    this.listener = cb;
    return { cancel: () => (this.listener = null), done: new Promise<void>(() => {}) };
  }) as TelegramClient["watchEvents"];

  /** What /start <code> in Telegram does. */
  pair() {
    this.st = create(TelegramStatusSchema, { ...this.st, user: create(TelegramUserSchema, { id: 42n, name: "Tien", username: "tien", pairedAtUnixMs: BigInt(NOW) }) });
    this.listener?.(create(EventSchema, { kind: { case: "telegramUpdated", value: this.st } }));
  }
}

const host = (fake: FakeTelegram) => [{ id: "", label: "devbox", client: fake }];

describe("TelegramSettings", () => {
  it("saves a token and never shows it again", async () => {
    const fake = new FakeTelegram();
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    const input = (await screen.findByLabelText("Bot token")) as HTMLInputElement;
    expect(input.type).toBe("password");
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.change(input, { target: { value: "not a token" } });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(input, { target: { value: ` ${TOKEN} ` } });
    fireEvent.click(save);
    await screen.findByText("@box_bot");
    expect(fake.tokens).toEqual([TOKEN]);
    expect(screen.getByRole("status").textContent).toBe("Running");
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(screen.queryByLabelText("Bot token")).toBeNull();
  });

  it("shows Telegram's refusal of a token", async () => {
    const fake = new FakeTelegram();
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    fireEvent.change(await screen.findByLabelText("Bot token"), { target: { value: `${TOKEN.slice(0, -1)}x` } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Telegram does not know this token");
  });

  it("pairs with a code, a link and a QR code, and closes when the user pairs", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pair Telegram" }));
    const card = await screen.findByLabelText("Pairing");
    expect(within(card).getByLabelText("Pairing command").textContent).toBe("/start K7QM2X9P");
    expect(within(card).getByRole("link", { name: "Open in Telegram" }).getAttribute("href")).toBe("https://t.me/box_bot?start=K7QM2X9P");
    expect(within(card).getByLabelText("Telegram pairing QR code")).toBeTruthy();
    expect(within(card).getByText("Expires in 5:00")).toBeTruthy();

    act(() => fake.pair());
    await waitFor(() => expect(screen.queryByLabelText("Pairing")).toBeNull());
    expect(screen.getByText("Paired with Tien (@tien). Notifications go to your chat with @box_bot.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unpair" })).toBeTruthy();
  });

  it("cancels the code when the pairing card closes", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    fireEvent.click(await screen.findByRole("button", { name: "Pair Telegram" }));
    await screen.findByLabelText("Pairing");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByLabelText("Pairing")).toBeNull();
    expect(fake.cancelled).toEqual(["K7QM2X9P"]);
  });

  it("unpairs only after the inline confirm", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    fake.st = create(TelegramStatusSchema, {
      ...fake.st,
      user: create(TelegramUserSchema, { id: 42n, name: "Tien", pairedAtUnixMs: 1n }),
      group: create(TelegramGroupSchema, { title: "Aven agents", forum: true, topics: 1 }),
    });
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    expect(await screen.findByText("Aven agents · 1 project topic")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unpair" }));
    const confirm = screen.getByRole("group", { name: "Unpair Tien" });
    // Escape backs out, nothing sent.
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Unpair Tien" })).toBeNull();
    expect(fake.unpaired).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Unpair" }));
    fireEvent.click(screen.getByRole("button", { name: "Unpair Telegram user" }));
    await screen.findByText("Nobody yet");
    expect(fake.unpaired).toEqual([42n]);
  });

  it("switches notifications only and the bot, and removes the bot after a confirm", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    fireEvent.click(await screen.findByLabelText("Notifications only"));
    await waitFor(() => expect(fake.settings).toEqual([{ enabled: true, notificationsOnly: true }]));
    fireEvent.click(screen.getByLabelText("Run the bot on devbox"));
    await waitFor(() => expect(fake.settings.at(-1)).toEqual({ enabled: false, notificationsOnly: true }));
    expect(await screen.findByText("Turn the bot on to pair.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair Telegram" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Remove bot" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Remove the bot" })).getByRole("button", { name: "Remove bot" }));
    await screen.findByLabelText("Bot token");
    expect(fake.tokens.at(-1)).toBe("");
  });

  it("turns notifications off while the bot keeps running, and says when it then sends nothing", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    const send = (await screen.findByLabelText("Send notifications")) as HTMLInputElement;
    expect(send.checked).toBe(true);
    expect(send.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.click(send);
    await waitFor(() => expect(fake.settings).toEqual([{ enabled: true, notificationsOnly: false, notificationsOff: true }]));
    await waitFor(() => expect((screen.getByLabelText("Send notifications") as HTMLInputElement).checked).toBe(false));
    expect((screen.getByLabelText("Run the bot on devbox") as HTMLInputElement).checked).toBe(true);
    // Notifications only does not touch the switch, and the help says what the pair means.
    fireEvent.click(screen.getByLabelText("Notifications only"));
    await waitFor(() => expect(fake.settings.at(-1)).toEqual({ enabled: true, notificationsOnly: true }));
    await waitFor(() => expect(document.getElementById(send.getAttribute("aria-describedby")!)?.textContent).toBe("Off with Notifications only: the bot sends nothing and answers only /help."));
    fireEvent.click(screen.getByLabelText("Send notifications"));
    await waitFor(() => expect(fake.settings.at(-1)).toEqual({ enabled: true, notificationsOnly: true, notificationsOff: false }));
  });

  it("turns agent replies off on their own, and says why none come with Notifications only", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    const replies = (await screen.findByLabelText("Send agent replies to the chat they came from")) as HTMLInputElement;
    expect(replies.checked).toBe(true);
    const help = () => document.getElementById(replies.getAttribute("aria-describedby")!)?.textContent;
    expect(help()).toBe("When you type into an agent from Telegram, its answer is posted there once it finishes, even with notifications off.");
    fireEvent.click(replies);
    await waitFor(() => expect(fake.settings).toEqual([{ enabled: true, notificationsOnly: false, repliesOff: true }]));
    await waitFor(() => expect((screen.getByLabelText("Send agent replies to the chat they came from") as HTMLInputElement).checked).toBe(false));
    expect((screen.getByLabelText("Send notifications") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText("Notifications only"));
    await waitFor(() => expect(help()).toBe("With Notifications only nothing is typed into agents from Telegram, so no reply comes back."));
    fireEvent.click(screen.getByLabelText("Send agent replies to the chat they came from"));
    await waitFor(() => expect(fake.settings.at(-1)).toEqual({ enabled: true, notificationsOnly: true, repliesOff: false }));
  });

  it("says when the bot is polled elsewhere and retries", async () => {
    const fake = new FakeTelegram();
    await fake.setTelegramToken(TOKEN);
    fake.st = create(TelegramStatusSchema, { ...fake.st, state: TelegramState.CONFLICT, error: "This bot is polled elsewhere. Use one bot per machine." });
    render(<TelegramSettings machines={host(fake)} now={() => NOW} />);
    expect((await screen.findByRole("status")).textContent).toBe("Stopped: this bot is polled elsewhere");
    expect(screen.getByText("This bot is polled elsewhere. Use one bot per machine.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair Telegram" })).toHaveProperty("disabled", true);
    expect(screen.getByText("Pairing works once the bot runs again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Running"));
    expect(screen.getByRole("button", { name: "Pair Telegram" })).toHaveProperty("disabled", false);
  });

  it("picks the machine when there are several, with the CLI for remotes", async () => {
    const a = new FakeTelegram();
    const b = new FakeTelegram();
    await b.setTelegramToken(TOKEN);
    render(
      <TelegramSettings
        machines={[
          { id: "", label: "devbox", client: a },
          { id: "m1", label: "build-01", client: b },
          { id: "m2", label: "gpu-box", client: null },
        ]}
        now={() => NOW}
      />,
    );
    const select = (await screen.findByLabelText("Machine")) as HTMLSelectElement;
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["devbox", "build-01"]);
    await screen.findByLabelText("Bot token");
    fireEvent.change(select, { target: { value: "m1" } });
    await screen.findByText("@box_bot");
    expect(screen.getByText(/Over SSH on build-01/)).toBeTruthy();
  });

  it("asks for a connected machine when there is none", () => {
    render(<TelegramSettings machines={[{ id: "", label: "devbox", client: null }]} />);
    expect(screen.getByText("Connect a machine to set up its Telegram bot.")).toBeTruthy();
  });
});

describe("helpers", () => {
  it("accepts BotFather tokens only", () => {
    expect(TOKEN_RE.test(TOKEN)).toBe(true);
    expect(TOKEN_RE.test("123:short")).toBe(false);
    expect(TOKEN_RE.test(`${TOKEN} extra`)).toBe(false);
  });
  it("words the state", () => {
    expect(stateLine(create(TelegramStatusSchema, { state: TelegramState.RUNNING }))).toEqual({ text: "Running", problem: false });
    expect(stateLine(create(TelegramStatusSchema, { state: TelegramState.RUNNING, error: "x" })).problem).toBe(true);
    expect(stateLine(create(TelegramStatusSchema, { state: TelegramState.ERROR })).text).toBe("Stopped: Telegram refused the token");
    expect(stateLine(create(TelegramStatusSchema, { state: TelegramState.OFF })).text).toBe("Off");
  });
});
