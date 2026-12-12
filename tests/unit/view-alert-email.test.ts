import assert from "node:assert/strict";
import test from "node:test";

import {
  buildViewAlertEmail,
  formatReadingTime,
  formatViewAlertTime,
  type ViewAlertEmailProps,
} from "@/server/emails/templates/viewAlert";

const STARTED_AT = new Date("2026-12-12T14:05:09.000Z");

const documentAlert: ViewAlertEmailProps = {
  resourceType: "document",
  documentTitle: "Q3 Investor Update",
  viewerEmail: "jamie@example.com",
  linkCollectsEmail: true,
  linkName: "Investor link",
  startedAt: STARTED_AT,
  readingMs: 270_000,
  analyticsUrl: "https://dockosha.test/documents/view/doc-1/analytics",
  recipientRole: "link_creator",
  workspaceName: "Acme Capital",
};

const roomAlert = (filesOpened: string[]): ViewAlertEmailProps => ({
  resourceType: "data_room",
  dataRoomName: "Series A Data Room",
  filesOpened,
  viewerEmail: null,
  linkCollectsEmail: false,
  linkName: "Room link",
  startedAt: STARTED_AT,
  readingMs: 45_000,
  analyticsUrl: "https://dockosha.test/data-rooms/room-1/analytics",
  recipientRole: "workspace_creator",
  workspaceName: "Acme Capital",
});

const fileNames = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `File ${index + 1}.pdf`);

test("a document alert says who, which file, when and for how long", () => {
  const email = buildViewAlertEmail(documentAlert);

  assert.equal(email.subject, "jamie@example.com viewed Q3 Investor Update");
  for (const body of [email.html, email.text]) {
    assert.ok(body.includes("jamie@example.com"), "who");
    assert.ok(body.includes("Q3 Investor Update"), "the file");
    assert.ok(body.includes("Investor link"), "the link");
    assert.ok(body.includes("12 Dec 2026, 14:05 UTC"), "when");
    assert.ok(body.includes("4 min 30 s"), "reading time");
    assert.ok(
      body.includes("https://dockosha.test/documents/view/doc-1/analytics"),
      "the analytics link",
    );
  }
});

test("the viewer's email shows only when the link collects it, otherwise Someone", () => {
  const notCollected = buildViewAlertEmail({
    ...documentAlert,
    linkCollectsEmail: false,
  });
  assert.equal(notCollected.subject, "Someone viewed Q3 Investor Update");
  for (const body of [
    notCollected.subject,
    notCollected.html,
    notCollected.text,
  ]) {
    assert.ok(!body.includes("jamie@example.com"));
  }
  assert.ok(notCollected.text.includes("Someone"));

  const noEmail = buildViewAlertEmail({ ...documentAlert, viewerEmail: null });
  assert.equal(noEmail.subject, "Someone viewed Q3 Investor Update");
  assert.ok(noEmail.html.includes("Someone"));
});

test("a room alert lists the files opened, with and N more past 20", () => {
  const email = buildViewAlertEmail(roomAlert(fileNames(23)));

  assert.equal(email.subject, "Someone visited Series A Data Room");
  for (const body of [email.html, email.text]) {
    assert.ok(body.includes("Series A Data Room"), "the room");
    assert.ok(body.includes("File 1.pdf"), "the first file");
    assert.ok(body.includes("File 20.pdf"), "the twentieth file");
    assert.ok(!body.includes("File 21.pdf"), "nothing past 20");
    assert.ok(body.includes("and 3 more"), "the rest are counted");
    assert.ok(body.includes("12 Dec 2026, 14:05 UTC"), "when");
    assert.ok(body.includes("45 s"), "reading time");
  }

  const twenty = buildViewAlertEmail(roomAlert(fileNames(20)));
  assert.ok(twenty.text.includes("File 20.pdf"));
  assert.ok(!twenty.text.includes("more"));
});

test("a room visit that opened no file says so", () => {
  const email = buildViewAlertEmail(roomAlert([]));
  assert.ok(email.text.includes("No files opened"));
  assert.ok(email.html.includes("No files opened"));
});

test("the wording says why the recipient got the alert", () => {
  const linkCreator = buildViewAlertEmail(documentAlert);
  assert.match(linkCreator.text, /because you created this link/);

  const workspaceCreator = buildViewAlertEmail({
    ...documentAlert,
    recipientRole: "workspace_creator",
  });
  assert.match(
    workspaceCreator.text,
    /because you created the workspace Acme Capital/,
  );

  const both = buildViewAlertEmail({
    ...documentAlert,
    recipientRole: "link_and_workspace_creator",
  });
  assert.match(
    both.text,
    /because you created this link and the workspace Acme Capital/,
  );

  for (const email of [linkCreator, workspaceCreator, both]) {
    assert.match(email.text, /turn off Email notifications/);
    assert.match(email.html, /turn off Email notifications/);
  }
});

test("names from the workspace are escaped in the HTML and kept to one line in the subject", () => {
  const email = buildViewAlertEmail({
    ...documentAlert,
    documentTitle: 'Plan <script>alert("x")</script>\r\nBcc: evil@example.com',
    linkName: "<b>link</b>",
  });

  assert.ok(!email.html.includes("<script>"));
  assert.ok(email.html.includes("&lt;script&gt;"));
  assert.ok(!email.html.includes("<b>link</b>"));
  assert.ok(!/[\r\n]/.test(email.subject));
});

test("reading time reads like 4 min 30 s", () => {
  assert.equal(formatReadingTime(0), "0 s");
  assert.equal(formatReadingTime(999), "0 s");
  assert.equal(formatReadingTime(45_000), "45 s");
  assert.equal(formatReadingTime(240_000), "4 min");
  assert.equal(formatReadingTime(270_000), "4 min 30 s");
  assert.equal(formatReadingTime(3_600_000), "1 h");
  assert.equal(formatReadingTime(3_900_000), "1 h 5 min");
  assert.equal(formatReadingTime(-5), "0 s");
});

test("the visit time is written in UTC", () => {
  assert.equal(formatViewAlertTime(STARTED_AT), "12 Dec 2026, 14:05 UTC");
  assert.equal(
    formatViewAlertTime(new Date("2027-01-03T09:07:00.000Z")),
    "3 Jan 2027, 09:07 UTC",
  );
});
