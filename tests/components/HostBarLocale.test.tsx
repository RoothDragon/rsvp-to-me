import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/components/render";
import dutch from "@/messages/nl-NL.json";
import { testTheme } from "./helpers/theme";
const { sendBlast, retryBlast } = vi.hoisted(() => ({ sendBlast: vi.fn(), retryBlast: vi.fn() }));
vi.mock("@/app/actions/event", () => ({
  sendBlast,
  retryBlast,
  sendSmsBlast: vi.fn(),
  saveEventSettings: vi.fn(),
  previewGuestInvitations: vi.fn(),
  sendGuestInvitations: vi.fn(),
}));
import { HostBar } from "@/components/event/HostBar";
describe("localized host messaging", () => {
  it("retries only the saved email attempt after a partial send", async () => {
    sendBlast.mockResolvedValue({
      success: true,
      sent: 49,
      retryable: 1,
      unknown: 2,
      retryToken: "opaque",
    });
    retryBlast.mockResolvedValue({ success: true, sent: 50, retryable: 0, unknown: 2 });
    render(
      <HostBar
        eventId="event-1"
        eventSlug="party"
        theme={testTheme}
        visibility="PUBLIC"
        channelConfig={{ email: true, sms: false }}
      />,
      { locale: "nl-NL", messages: dutch }
    );
    fireEvent.click(screen.getByRole("button", { name: "Bericht sturen" }));
    fireEvent.change(screen.getByPlaceholderText("Typ je bericht…"), { target: { value: "Test" } });
    fireEvent.click(screen.getByRole("button", { name: "Bericht versturen" }));
    expect(
      await screen.findByText("Verzonden: 49. Opnieuw te proberen: 1. Bezorging onbevestigd: 2.")
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Niet-verzonden e-mails opnieuw proberen" })
    );
    expect(
      await screen.findByText("Verzonden: 50. Opnieuw te proberen: 0. Bezorging onbevestigd: 2.")
    ).toBeVisible();
    expect(retryBlast).toHaveBeenCalledWith("event-1", "opaque", null);
    expect(
      screen.queryByRole("button", { name: "Niet-verzonden e-mails opnieuw proberen" })
    ).toBeNull();
  });
  it.each([
    [2, "E-mail verzonden naar 2 gasten.", "rgb(74, 222, 128)"],
    [0, "Geen gasten met een e-mailadres gevonden.", "rgb(248, 113, 113)"],
  ])(
    "styles Dutch delivery feedback from the result for %i recipients",
    async (sent, message, color) => {
      sendBlast.mockResolvedValue({ success: true, sent });
      render(
        <HostBar
          eventId="event-1"
          eventSlug="party"
          theme={testTheme}
          visibility="PUBLIC"
          channelConfig={{ email: true, sms: false }}
        />,
        { locale: "nl-NL", messages: dutch }
      );
      expect(screen.getByRole("button", { name: "Openbaar" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Bericht sturen" }));
      fireEvent.change(screen.getByPlaceholderText("Typ je bericht…"), {
        target: { value: "Host-authored message stays verbatim" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Bericht versturen" }));
      await waitFor(() => expect(screen.getByText(message)).toBeVisible());
      expect(screen.getByText(message).style.color).toBe(color);
      expect(sendBlast).toHaveBeenCalledWith(
        "event-1",
        "Host-authored message stays verbatim",
        ["ALL"],
        null
      );
    }
  );
});
