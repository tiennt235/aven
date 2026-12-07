// @vitest-environment jsdom
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guessDeviceName, PairPage } from "./pair";

afterEach(cleanup);

const ok = () => new Response(JSON.stringify({ device_id: "dev_1" }), { status: 200 });

describe("PairPage", () => {
  it("pairs once with the secret from the link, under StrictMode", async () => {
    const fetch = vi.fn(async () => ok());
    const done = vi.fn();
    const clearHash = vi.fn();
    render(
      <StrictMode>
        <PairPage hash="#s3cret" clearHash={clearHash} done={done} fetch={fetch} defaultName="iPhone" />
      </StrictMode>,
    );
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(clearHash).toHaveBeenCalled();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/pair");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(init.body as string)).toEqual({ secret: "s3cret", name: "iPhone" });
  });

  it("asks for the code and shows the daemon's error", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "this pairing code is wrong" }), { status: 401 }));
    const done = vi.fn();
    render(<PairPage hash="" clearHash={() => {}} done={done} fetch={fetch} />);
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "abcd-1234" } });
    fireEvent.change(screen.getByLabelText("Device name"), { target: { value: "Work phone" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "this pairing code is wrong");
    expect(JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ code: "abcd-1234", name: "Work phone" });
    expect(done).not.toHaveBeenCalled();
  });

  it("guesses device names", () => {
    expect(guessDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("iPhone");
    expect(guessDeviceName("Mozilla/5.0 (Linux; Android 15)")).toBe("Android");
  });
});
