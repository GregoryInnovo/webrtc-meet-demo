import { mkdir, writeFile } from "node:fs/promises";

type HeadlessStatus = "idle" | "starting" | "joined" | "error";

export type HeadlessMeetState = {
  status: HeadlessStatus;
  meetingUrl: string | null;
  displayName: string | null;
  headless: boolean;
  lastError: string | null;
  startedAt: string | null;
  updatedAt: string;
};

type JoinOptions = {
  meetingUrl: string;
  displayName?: string;
  headless?: boolean;
  stealth?: boolean;
  channel?: string;
  presentationUrl?: string;
};

type LogLevel = "info" | "warn" | "error";

type Logger = (level: LogLevel, message: string) => void;

type BrowserChannel =
  | "chromium"
  | "chrome"
  | "chrome-beta"
  | "chrome-dev"
  | "chrome-canary"
  | "msedge"
  | "msedge-beta"
  | "msedge-dev"
  | "msedge-canary";

type LaunchBrowserContextOptions = {
  chromium: any;
  userDataDir: string;
  headless: boolean;
  userAgent?: string;
  preferredChannel: BrowserChannel;
  preferTabCapture?: boolean;
  logger: Logger;
};

type JoinAttemptOptions = {
  meetingUrl: string;
  displayName: string | null;
  headless: boolean;
  stealth: boolean;
  preferredChannel: BrowserChannel;
  presentationUrl: string | null;
  userDataDir: string;
  chromium: any;
};

const DEFAULT_STATE: HeadlessMeetState = {
  status: "idle",
  meetingUrl: null,
  displayName: null,
  headless: true,
  lastError: null,
  startedAt: null,
  updatedAt: new Date().toISOString()
};

export class HeadlessMeetController {
  private context: any = null;
  private page: any = null;
  private state: HeadlessMeetState = { ...DEFAULT_STATE };
  private readonly logger: Logger;

  constructor(logger?: Logger) {
    this.logger = logger ?? (() => {});
  }

  getState() {
    return { ...this.state };
  }

  async join(options: JoinOptions) {
    const meetingUrl = normalizeGoogleMeetUrl(options.meetingUrl);
    const displayName = sanitizeDisplayName(options.displayName);
    const headless = options.headless ?? true;
    const stealth = options.stealth ?? true;
    const preferredChannel = sanitizeChannel(options.channel ?? process.env.MEET_BOT_CHANNEL ?? "chrome");
    const presentationUrl = normalizePresentationUrl(options.presentationUrl ?? process.env.MEET_BOT_PRESENTATION_URL ?? "");
    const maxRetries = getHeadlessRetryCount(headless);
    const totalAttempts = maxRetries + 1;
    const channelAttemptOrder = getChannelAttemptOrder(preferredChannel);

    await this.closeContext();
    this.logger("info", `Starting join flow (headless=${headless}, stealth=${stealth}) for ${meetingUrl}`);

    this.updateState({
      status: "starting",
      meetingUrl,
      displayName,
      headless,
      lastError: null,
      startedAt: null
    });

    const playwrightModule = await import("playwright");
    const chromium = playwrightModule.chromium;
    const userDataDir = process.env.MEET_BOT_PROFILE_DIR ?? `${process.cwd()}/.meet-bot-profile`;
    this.logger("info", `Launching Chromium persistent context at ${userDataDir}`);

    let lastErrorMessage = "Unknown error";

    for (let attemptIndex = 0; attemptIndex < totalAttempts; attemptIndex += 1) {
      const attemptChannel = channelAttemptOrder[Math.min(attemptIndex, channelAttemptOrder.length - 1)];
      this.logger(
        "info",
        `Join attempt ${attemptIndex + 1}/${totalAttempts} (headless=${headless}, stealth=${stealth}, channel=${attemptChannel}).`
      );

      try {
        const state = await this.joinOnce({
          meetingUrl,
          displayName,
          headless,
          stealth,
          preferredChannel: attemptChannel,
          presentationUrl,
          userDataDir,
          chromium
        });
        return state;
      } catch (error) {
        lastErrorMessage = toErrorMessage(error);
        await this.closeContext();

        if (!shouldRetryJoinAttempt(lastErrorMessage, headless, attemptIndex, totalAttempts)) {
          break;
        }

        const delayMs = getRetryDelayMs(attemptIndex);
        this.logger("warn", `Join attempt ${attemptIndex + 1} failed: ${lastErrorMessage}. Retrying in ${delayMs}ms.`);
        await sleep(delayMs);
      }
    }

    this.logger("error", `Join flow failed: ${lastErrorMessage}`);
    await this.closeContext();
    this.updateState({
      status: "error",
      meetingUrl,
      displayName,
      headless,
      lastError: lastErrorMessage,
      startedAt: null
    });
    throw new Error(lastErrorMessage);
  }

  async leave() {
    this.logger("info", "Stopping headless bot session.");
    await this.closeContext();
    this.updateState({
      status: "idle",
      meetingUrl: null,
      displayName: null,
      lastError: null,
      startedAt: null
    });
    return this.getState();
  }

  private async closeContext() {
    if (this.page) {
      this.page = null;
    }

    if (this.context) {
      try {
        this.logger("info", "Closing browser context.");
        await this.context.close();
      } catch {
        // Ignore teardown errors.
        this.logger("warn", "Error while closing browser context; ignored.");
      } finally {
        this.context = null;
      }
    }
  }

  private updateState(next: Partial<HeadlessMeetState>) {
    this.state = {
      ...this.state,
      ...next,
      updatedAt: new Date().toISOString()
    };
  }

  private attachPageDebugLogs(page: any) {
    const recentPageErrors = new Map<string, number>();

    page.on("pageerror", (error: unknown) => {
      const message = toErrorMessage(error);
      const now = Date.now();
      const lastAt = recentPageErrors.get(message) ?? 0;
      if (now - lastAt > 1_000) {
        this.logger("warn", `Page error: ${message}`);
        recentPageErrors.set(message, now);
      }
    });
    page.on("requestfailed", (request: any) => {
      const url = String(request.url?.() ?? "");
      const method = String(request.method?.() ?? "");
      const failureText = String(request.failure?.()?.errorText ?? "unknown");
      this.logger("warn", `Request failed: ${method} ${url} (${failureText})`);
    });
    page.on("console", (msg: any) => {
      const type = String(msg.type?.() ?? "log");
      const text = String(msg.text?.() ?? "");
      if (!text) {
        return;
      }
      this.logger("info", `Page console [${type}]: ${text.slice(0, 280)}`);
    });
  }

  private async joinOnce(options: JoinAttemptOptions) {
    const { meetingUrl, displayName, headless, stealth, preferredChannel, presentationUrl, userDataDir, chromium } = options;
    const userAgent = headless ? getDesktopChromeUserAgent() : undefined;
    const context = await launchBrowserContext({
      chromium,
      userDataDir,
      headless,
      userAgent,
      preferredChannel,
      preferTabCapture: Boolean(presentationUrl),
      logger: this.logger
    });

    const page = context.pages()[0] ?? (await context.newPage());
    this.context = context;
    this.page = page;
    if (stealth) {
      await applyStealth(context);
      this.logger("info", "Stealth init scripts applied.");
    }
    if (userAgent) {
      this.logger("info", `Using custom user-agent: ${userAgent}`);
    }
    this.attachPageDebugLogs(page);

    this.logger("info", "Navigating to Google Meet page.");
    await page.goto(meetingUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(1_500);
    this.logger("info", "Meet page loaded.");
    this.logger("info", `Current page: title="${await page.title().catch(() => "-")}" url="${page.url?.() ?? "-"}"`);
    const consentAccepted = await maybeAcceptConsent(page);
    if (consentAccepted) {
      this.logger("info", "Consent banner accepted.");
      await page.waitForTimeout(800);
    }
    const blockReason = await detectBlockingMessage(page);
    if (blockReason) {
      this.logger("warn", `Potential pre-join blocker detected: ${blockReason}`);
      const artifactPath = await writeDebugArtifacts(page, "blocked-before-join");
      this.logger("warn", `Saved debug artifacts at ${artifactPath}`);
      throw new Error(`Meet blocked this session before join: ${blockReason}`);
    }

    if (displayName) {
      const displayNameSet = await maybeFillDisplayName(page, displayName);
      this.logger(
        displayNameSet ? "info" : "warn",
        displayNameSet ? `Display name set to "${displayName}".` : "Display name input not found."
      );
    }

    const toggledOn = await maybeTurnOnMicAndCamera(page);
    this.logger("info", `Pre-join device toggles clicked (turn on): ${toggledOn}.`);

    const joined = await clickJoinButton(page);
    if (!joined) {
      this.logger("error", "Join button not found or could not be clicked.");
      const artifactPath = await writeDebugArtifacts(page, "join-not-found");
      this.logger("warn", `Saved debug artifacts at ${artifactPath}`);
      throw new Error("Could not find Meet join button (Join now / Ask to join).");
    }
    this.logger("info", "Join button clicked.");
    await runPostJoinActions(page, this.logger, { presentationUrl });

    this.updateState({
      status: "joined",
      meetingUrl,
      displayName,
      headless,
      lastError: null,
      startedAt: new Date().toISOString()
    });

    this.logger("info", "Headless bot join flow completed.");
    return this.getState();
  }
}

type PostJoinOptions = {
  presentationUrl?: string | null;
};

type ScreenShareOptions = {
  presentationUrl?: string | null;
};

async function runPostJoinActions(page: any, logger: Logger, options: PostJoinOptions = {}) {
  const sendChat = parseBooleanEnv("MEET_BOT_SEND_CHAT_ON_JOIN", true);
  const shareScreen = parseBooleanEnv("MEET_BOT_SHARE_SCREEN_ON_JOIN", false);
  const ensureDevicesOn = parseBooleanEnv("MEET_BOT_ENSURE_MIC_CAMERA_ON", true);
  const includePresentationInChat = parseBooleanEnv("MEET_BOT_INCLUDE_PRESENTATION_IN_CHAT", true);
  const chatMessage = (process.env.MEET_BOT_CHAT_MESSAGE ?? "Hello soy Greg bot").trim();
  const presentationLabel = (process.env.MEET_BOT_PRESENTATION_LABEL ?? "Presentacion").trim();
  const presentationUrl = normalizePresentationUrl(options.presentationUrl ?? process.env.MEET_BOT_PRESENTATION_URL ?? "");

  if (!sendChat && !shareScreen && !ensureDevicesOn) {
    return;
  }

  const inCallReady = await waitForInCallUi(page, 18_000);
  if (!inCallReady) {
    logger("warn", "Post-join actions skipped: in-call controls were not detected yet.");
    return;
  }

  if (ensureDevicesOn) {
    const turnedOn = await maybeTurnOnMicAndCamera(page);
    logger("info", `In-call device toggles clicked (turn on): ${turnedOn}.`);
  }

  if (sendChat) {
    const finalMessage = buildChatMessage(chatMessage, presentationUrl, includePresentationInChat, presentationLabel);
    if (!finalMessage) {
      logger("warn", "Chat action skipped: empty message.");
    } else {
      logger("info", "Post-join action: sending Meet chat message.");
      const sent = await sendChatMessage(page, finalMessage);
      logger(sent ? "info" : "warn", sent ? `Chat message sent: "${finalMessage}".` : "Chat message could not be sent.");
    }
  }

  if (shareScreen) {
    if (presentationUrl) {
      logger("info", `Post-join action: preparing presentation tab ${presentationUrl}`);
      const prepared = await ensurePresentationTab(page, presentationUrl, logger);
      logger(prepared ? "info" : "warn", prepared ? "Presentation tab ready." : "Presentation tab could not be prepared.");
    }

    logger("info", "Post-join action: starting screen sharing.");
    const started = await startScreenSharing(page, { presentationUrl });
    if (!started) {
      const artifactPath = await writeDebugArtifacts(page, "screen-share-failed");
      logger("warn", `Saved debug artifacts at ${artifactPath}`);
    }
    logger(started ? "info" : "warn", started ? "Screen sharing started." : "Screen sharing could not be started.");
  }
}

async function waitForInCallUi(page: any, timeoutMs: number) {
  const leaveCallNames = [
    /leave call/i,
    /hang up/i,
    /exit call/i,
    /abandonar llamada/i,
    /salir de la llamada/i,
    /colgar/i
  ];
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const ready = await hasRoleByNames(page, "button", leaveCallNames);
    if (ready) {
      return true;
    }
    await page.waitForTimeout(600);
  }

  return false;
}

async function maybeFillDisplayName(page: any, displayName: string) {
  const inputSelectors = [
    'input[aria-label="Your name"]',
    'input[placeholder*="name" i]',
    'input[type="text"]'
  ];

  for (const selector of inputSelectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) === 0) {
      continue;
    }

    try {
      await locator.fill(displayName, { timeout: 1_500 });
      return true;
    } catch {
      // Keep trying other selectors.
    }
  }

  return false;
}

async function maybeTurnOnMicAndCamera(page: any) {
  const labels = [
    /turn on microphone/i,
    /turn on camera/i,
    /unmute/i,
    /start video/i,
    /microphone is off/i,
    /camera is off/i,
    /activar micr[oó]fono/i,
    /activar c[aá]mara/i,
    /encender micr[oó]fono/i,
    /encender c[aá]mara/i,
    /reactivar micr[oó]fono/i,
    /reactivar c[aá]mara/i
  ];
  let clicks = 0;

  for (const label of labels) {
    const button = page.getByRole("button", { name: label }).first();
    if ((await button.count()) === 0) {
      continue;
    }

    try {
      await button.click({ timeout: 1_500 });
      clicks += 1;
    } catch {
      // If click fails, continue; joining may still work.
    }
  }

  return clicks;
}

async function sendChatMessage(page: any, message: string) {
  const chatOpened = await openChatPanel(page);
  if (!chatOpened) {
    return false;
  }

  const input = await findVisibleLocator(page, [
    'textarea[aria-label*="message" i]',
    'textarea[aria-label*="mensaje" i]',
    'div[contenteditable="true"][aria-label*="message" i]',
    'div[contenteditable="true"][aria-label*="mensaje" i]',
    '[role="textbox"][contenteditable="true"]',
    'textarea',
    '[role="textbox"]'
  ]);

  if (!input) {
    return false;
  }

  try {
    await input.click({ timeout: 1_500 });
    const isTextField = await input
      .evaluate((el: HTMLElement) => {
        const tag = String(el.tagName || "").toLowerCase();
        return tag === "textarea" || tag === "input";
      })
      .catch(() => false);

    if (isTextField) {
      await input.fill(message, { timeout: 2_000 });
    } else {
      await page.keyboard.type(message, { delay: 12 });
    }
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    return true;
  } catch {
    return false;
  }
}

function buildChatMessage(baseMessage: string, presentationUrl: string, includePresentationInChat: boolean, presentationLabel: string) {
  const base = (baseMessage || "").trim();
  if (!includePresentationInChat || !presentationUrl) {
    return base;
  }

  const label = (presentationLabel || "Presentacion").trim();
  if (!base) {
    return `${label}: ${presentationUrl}`;
  }

  if (base.includes(presentationUrl)) {
    return base;
  }

  return `${base}\n${label}: ${presentationUrl}`;
}

async function openChatPanel(page: any) {
  if (await isChatInputVisible(page)) {
    return true;
  }

  const chatButtonNames = [
    /chat/i,
    /messages/i,
    /in-call messages/i,
    /mensajes/i,
    /chatear/i
  ];

  if (await clickRoleByNames(page, "button", chatButtonNames, 1_500)) {
    await page.waitForTimeout(400);
    if (await isChatInputVisible(page)) {
      return true;
    }
  }

  if (await clickRoleByNames(page, "tab", chatButtonNames, 1_500)) {
    await page.waitForTimeout(400);
    if (await isChatInputVisible(page)) {
      return true;
    }
  }

  const clickedByText = await clickByTextNeedles(page, ["chat", "messages", "mensajes", "chatear"]);
  if (clickedByText) {
    await page.waitForTimeout(400);
    if (await isChatInputVisible(page)) {
      return true;
    }
  }

  return false;
}

async function isChatInputVisible(page: any) {
  const input = await findVisibleLocator(page, [
    'textarea[aria-label*="message" i]',
    'textarea[aria-label*="mensaje" i]',
    'div[contenteditable="true"][aria-label*="message" i]',
    'div[contenteditable="true"][aria-label*="mensaje" i]',
    '[role="textbox"][contenteditable="true"]'
  ]);
  return Boolean(input);
}

async function ensurePresentationTab(page: any, presentationUrl: string, logger: Logger) {
  const normalizedUrl = normalizePresentationUrl(presentationUrl);
  if (!normalizedUrl) {
    return false;
  }

  const context = page.context();
  let presentationPage =
    context
      .pages()
      .find((candidate: any) => normalizePresentationUrl(String(candidate.url?.() ?? "")) === normalizedUrl) ?? null;
  if (!presentationPage) {
    presentationPage = await context.newPage();
  }

  try {
    await presentationPage.goto(normalizedUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await presentationPage.waitForTimeout(1_200);
    const title = await presentationPage.title().catch(() => "");
    logger("info", `Presentation tab loaded: title="${title || "-"}" url="${presentationPage.url?.() ?? normalizedUrl}"`);
    await page.bringToFront().catch(() => {});
    return true;
  } catch (error) {
    logger("warn", `Could not load presentation tab: ${toErrorMessage(error)}`);
    await page.bringToFront().catch(() => {});
    return false;
  }
}

async function startScreenSharing(page: any, options: ScreenShareOptions = {}) {
  const presentationUrl = normalizePresentationUrl(options.presentationUrl ?? "");
  const preferTabShare = Boolean(presentationUrl);
  const presentButtonNames = [
    /present now/i,
    /^present$/i,
    /share screen/i,
    /presentar ahora/i,
    /^presentar$/i,
    /compartir pantalla/i
  ];
  const presentNeedles = ["present now", "present", "share screen", "presentar ahora", "presentar", "compartir pantalla"];
  const shareButtonNames = [/share/i, /compartir/i, /start sharing/i, /present/i, /iniciar/i];

  await page.bringToFront().catch(() => {});
  const triggerClicked =
    (await clickRoleByNames(page, "button", presentButtonNames, 1_500)) ||
    (await clickByTextNeedles(page, presentNeedles));
  if (!triggerClicked) {
    return false;
  }

  await page.waitForTimeout(700);

  const tabChoiceNames = [
    /a tab/i,
    /your tab/i,
    /chrome tab/i,
    /this tab/i,
    /una pestaña/i,
    /esta pestaña/i,
    /pestaña/i
  ];
  const tabChoiceNeedles = ["a tab", "your tab", "chrome tab", "this tab", "una pestana", "esta pestana", "pestana"];

  const screenChoiceNames = [
    /your entire screen/i,
    /entire screen/i,
    /a window/i,
    /screen/i,
    /pantalla completa/i,
    /una ventana/i
  ];
  const screenChoiceNeedles = [
    "your entire screen",
    "entire screen",
    "a window",
    "screen",
    "pantalla completa",
    "una ventana"
  ];

  let choiceClicked = false;
  if (preferTabShare) {
    choiceClicked =
      (await clickRoleByNames(page, "menuitem", tabChoiceNames, 1_400)) ||
      (await clickRoleByNames(page, "button", tabChoiceNames, 1_400)) ||
      (await clickRoleByNames(page, "option", tabChoiceNames, 1_400)) ||
      (await clickByTextNeedles(page, tabChoiceNeedles));
  }

  if (!choiceClicked) {
    choiceClicked =
      (await clickRoleByNames(page, "menuitem", screenChoiceNames, 1_300)) ||
      (await clickRoleByNames(page, "button", screenChoiceNames, 1_300)) ||
      (await clickRoleByNames(page, "option", screenChoiceNames, 1_300)) ||
      (await clickByTextNeedles(page, screenChoiceNeedles));
  }

  if (choiceClicked) {
    await page.waitForTimeout(1_100);
  }

  const shareClicked =
    (await clickRoleByNames(page, "button", shareButtonNames, 1_500)) ||
    (await clickByTextNeedles(page, ["share", "compartir", "start sharing", "present", "iniciar"]));
  if (shareClicked) {
    await page.waitForTimeout(1_800);
  }

  if (await isPresentingNow(page)) {
    return true;
  }

  // If a tab share was requested and first try failed, retry with explicit tab option.
  if (preferTabShare) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(500);

    const reTriggerClicked =
      (await clickRoleByNames(page, "button", presentButtonNames, 1_500)) ||
      (await clickByTextNeedles(page, presentNeedles));
    if (reTriggerClicked) {
      await page.waitForTimeout(700);
      const tabChoiceClicked =
        (await clickRoleByNames(page, "menuitem", tabChoiceNames, 1_400)) ||
        (await clickRoleByNames(page, "button", tabChoiceNames, 1_400)) ||
        (await clickRoleByNames(page, "option", tabChoiceNames, 1_400)) ||
        (await clickByTextNeedles(page, tabChoiceNeedles));
      if (tabChoiceClicked) {
        await page.waitForTimeout(1_100);
      }
      await clickRoleByNames(page, "button", shareButtonNames, 1_500);
      await page.waitForTimeout(1_800);
      if (await isPresentingNow(page)) {
        return true;
      }
    }
  }

  return false;
}

async function isPresentingNow(page: any) {
  const stopPresentVisible = await hasRoleByNames(page, "button", [
    /stop presenting/i,
    /stop sharing/i,
    /dejar de presentar/i,
    /dejar de compartir/i,
    /detener presentaci[oó]n/i
  ]);
  if (stopPresentVisible) {
    return true;
  }

  const bodyText = await page.locator("body").innerText().catch(() => "");
  const normalized = normalizeText(bodyText);
  return normalized.includes("you are presenting") || normalized.includes("currently presenting") || normalized.includes("estas presentando");
}

async function clickRoleByNames(page: any, role: string, names: RegExp[], timeout: number) {
  for (const name of names) {
    const locator = page.getByRole(role as any, { name }).first();
    if ((await locator.count()) === 0) {
      continue;
    }
    try {
      await locator.click({ timeout });
      return true;
    } catch {
      // Keep trying alternate selectors.
    }
  }

  return false;
}

async function hasRoleByNames(page: any, role: string, names: RegExp[]) {
  for (const name of names) {
    const locator = page.getByRole(role as any, { name }).first();
    if ((await locator.count()) === 0) {
      continue;
    }
    const visible = await locator.isVisible().catch(() => false);
    if (visible) {
      return true;
    }
  }

  return false;
}

async function clickByTextNeedles(page: any, needles: string[]) {
  return page.evaluate((textNeedles: string[]) => {
    const normalize = (value: string) =>
      value
        .toLowerCase()
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .trim();

    const normalizedNeedles = textNeedles.map((needle) => normalize(needle));
    const candidates = Array.from(
      document.querySelectorAll<HTMLElement>('button,[role="button"],[role="tab"],[role="menuitem"],[role="option"]')
    );

    for (const candidate of candidates) {
      const text = normalize(candidate.innerText || candidate.textContent || candidate.getAttribute("aria-label") || "");
      if (!text) {
        continue;
      }
      const isMatch = normalizedNeedles.some((needle) => text.includes(needle));
      if (!isMatch) {
        continue;
      }
      const rect = candidate.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        continue;
      }
      candidate.click();
      return true;
    }

    return false;
  }, needles);
}

async function findVisibleLocator(page: any, selectors: string[], maxCandidates = 4) {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = await locator.count();
    const limit = Math.min(count, maxCandidates);
    for (let index = 0; index < limit; index += 1) {
      const candidate = locator.nth(index);
      const visible = await candidate.isVisible().catch(() => false);
      if (visible) {
        return candidate;
      }
    }
  }

  return null;
}

async function applyStealth(context: any) {
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", {
      get: () => undefined
    });

    Object.defineProperty(navigator, "platform", {
      get: () => "MacIntel"
    });

    Object.defineProperty(navigator, "languages", {
      get: () => ["en-US", "en"]
    });

    Object.defineProperty(navigator, "plugins", {
      get: () => [1, 2, 3, 4, 5]
    });

    // Basic chrome runtime shim expected by some anti-bot checks.
    if (!(window as any).chrome) {
      (window as any).chrome = {
        runtime: {}
      };
    }
  });
}

async function maybeAcceptConsent(page: any) {
  const consentNames = [
    /accept all/i,
    /i agree/i,
    /accept/i,
    /aceptar todo/i,
    /acepto/i,
    /aceptar/i,
    /accept everything/i
  ];

  for (const name of consentNames) {
    const button = page.getByRole("button", { name }).first();
    if ((await button.count()) > 0) {
      try {
        await button.click({ timeout: 1_500 });
        return true;
      } catch {
        // Continue searching.
      }
    }
  }

  for (const frame of page.frames()) {
    for (const name of consentNames) {
      const button = frame.getByRole("button", { name }).first();
      if ((await button.count()) > 0) {
        try {
          await button.click({ timeout: 1_500 });
          return true;
        } catch {
          // Continue searching.
        }
      }
    }
  }

  return false;
}

async function clickJoinButton(page: any) {
  const joinNames = [
    /join now/i,
    /ask to join/i,
    /request to join/i,
    /join/i,
    /unirse ahora/i,
    /unirme ahora/i,
    /solicitar unirse/i,
    /pedir unirse/i,
    /unirme/i,
    /entrar/i,
    /participar/i
  ];

  const textNeedles = [
    "join now",
    "ask to join",
    "request to join",
    "join",
    "unirse ahora",
    "unirme ahora",
    "solicitar unirse",
    "pedir unirse",
    "unirme",
    "entrar",
    "participar"
  ];

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const name of joinNames) {
      const roleButton = page.getByRole("button", { name }).first();
      if ((await roleButton.count()) > 0) {
        try {
          await roleButton.click({ timeout: 1_500 });
          return true;
        } catch {
          // Keep trying alternate selectors.
        }
      }

      const divButton = page.locator('[role="button"]').filter({ hasText: name }).first();
      if ((await divButton.count()) > 0) {
        try {
          await divButton.click({ timeout: 1_500 });
          return true;
        } catch {
          // Keep trying alternate selectors.
        }
      }
    }

    const clickedByText = await page.evaluate((needles: string[]) => {
      const normalize = (value: string) =>
        value
          .toLowerCase()
          .normalize("NFD")
          .replace(/\p{Diacritic}/gu, "")
          .trim();

      const normalizedNeedles = needles.map((needle) => normalize(needle));
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>('button,[role="button"],div[role="button"],span[role="button"]')
      );

      for (const candidate of candidates) {
        const text = normalize(candidate.innerText || candidate.textContent || candidate.getAttribute("aria-label") || "");
        if (!text) {
          continue;
        }
        const isMatch = normalizedNeedles.some((needle) => text.includes(needle));
        if (!isMatch) {
          continue;
        }
        const rect = candidate.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        candidate.click();
        return true;
      }

      return false;
    }, textNeedles);

    if (clickedByText) {
      return true;
    }

    await page.waitForTimeout(500);
  }

  return false;
}

async function detectBlockingMessage(page: any) {
  const bodyText = await page.locator("body").innerText().catch(() => "");
  const normalized = normalizeText(bodyText);
  const blockers = [
    "you cant join this video call",
    "you can't join this video call",
    "cant join this meeting",
    "unable to join",
    "inicia sesion",
    "iniciar sesion",
    "no puedes unirte",
    "no tienes acceso",
    "access denied"
  ];

  for (const blocker of blockers) {
    if (normalized.includes(normalizeText(blocker))) {
      return blocker;
    }
  }
  return "";
}

async function writeDebugArtifacts(page: any, reason: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = `${process.cwd()}/.meet-bot-debug`;
  await mkdir(dir, { recursive: true });

  const safeReason = reason.replace(/[^a-zA-Z0-9-_]/g, "_").slice(0, 40) || "debug";
  const screenshotPath = `${dir}/${stamp}-${safeReason}.png`;
  const htmlPath = `${dir}/${stamp}-${safeReason}.html`;

  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
  const html = await page.content().catch(() => "");
  if (html) {
    await writeFile(htmlPath, html, "utf8").catch(() => {});
  }

  return dir;
}

export function normalizeGoogleMeetUrl(value: string) {
  const raw = (value ?? "").trim();
  if (!raw) {
    throw new Error("Meeting URL/code is required.");
  }

  const directCode = extractMeetCode(raw);
  if (directCode) {
    return `https://meet.google.com/${directCode}`;
  }

  try {
    const parsed = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    if (parsed.hostname !== "meet.google.com") {
      throw new Error("Only meet.google.com links are allowed.");
    }

    const pathCode = extractMeetCode(parsed.pathname);
    if (!pathCode) {
      throw new Error("Google Meet code not found in URL.");
    }

    return `https://meet.google.com/${pathCode}`;
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("Invalid Google Meet URL/code.");
  }
}

function normalizePresentationUrl(value: string) {
  const raw = (value ?? "").trim();
  if (!raw) {
    return "";
  }

  try {
    const parsed = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    if (parsed.hostname !== "docs.google.com") {
      return "";
    }
    if (!parsed.pathname.includes("/presentation/d/")) {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function extractMeetCode(value: string) {
  const match = value.toLowerCase().match(/([a-z0-9]{3}-[a-z0-9]{4}-[a-z0-9]{3})/);
  return match?.[1] ?? "";
}

function sanitizeDisplayName(value?: string | null) {
  const cleaned = (value ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .slice(0, 24);
  return cleaned || null;
}

function toErrorMessage(error: unknown) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error ?? "Unknown error");
}

function getDesktopChromeUserAgent() {
  return (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
    "AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/124.0.0.0 Safari/537.36"
  );
}

async function launchBrowserContext(options: LaunchBrowserContextOptions) {
  const { chromium, userDataDir, headless, userAgent, preferredChannel, preferTabCapture, logger } = options;
  const launchCandidates: BrowserChannel[] =
    preferredChannel === "chromium" ? ["chromium"] : [preferredChannel, "chromium"];
  const autoSelectDesktopSource = (
    process.env.MEET_BOT_AUTO_SELECT_DESKTOP_SOURCE ?? (preferTabCapture ? "" : "Entire screen")
  ).trim();
  const autoSelectTabTitle =
    (process.env.MEET_BOT_AUTO_SELECT_TAB_TITLE ?? (preferTabCapture ? "Google Slides" : "")).trim();
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-infobars",
    "--lang=en-US",
    "--enable-usermedia-screen-capturing",
    "--use-fake-ui-for-media-stream"
  ];
  if (autoSelectTabTitle) {
    args.push(`--auto-select-tab-capture-source-by-title=${autoSelectTabTitle}`);
  } else if (autoSelectDesktopSource) {
    args.push(`--auto-select-desktop-capture-source=${autoSelectDesktopSource}`);
  }
  const commonOptions: Record<string, unknown> = {
    headless,
    viewport: {
      width: 1280,
      height: 720
    },
    locale: "en-US",
    permissions: ["camera", "microphone"],
    args
  };

  if (userAgent) {
    commonOptions.userAgent = userAgent;
  }

  let lastError: unknown = null;
  for (const candidate of launchCandidates) {
    const launchOptions: Record<string, unknown> = { ...commonOptions };
    if (candidate !== "chromium") {
      launchOptions.channel = candidate;
      logger("info", `Launching browser with channel "${candidate}".`);
    } else if (launchCandidates.length > 1) {
      logger("warn", "Falling back to bundled Chromium channel.");
    } else {
      logger("info", "Launching browser with bundled Chromium channel.");
    }

    try {
      return await chromium.launchPersistentContext(userDataDir, launchOptions);
    } catch (error) {
      lastError = error;
      logger("warn", `Browser launch failed for "${candidate}": ${toErrorMessage(error)}`);
    }
  }

  throw new Error(`Could not launch browser context: ${toErrorMessage(lastError)}`);
}

function getHeadlessRetryCount(headless: boolean) {
  if (!headless) {
    return 0;
  }

  const raw = Number(process.env.MEET_BOT_HEADLESS_RETRIES ?? "1");
  if (!Number.isFinite(raw)) {
    return 1;
  }
  return Math.min(Math.max(Math.floor(raw), 0), 3);
}

function getChannelAttemptOrder(preferredChannel: BrowserChannel) {
  if (preferredChannel === "chromium") {
    return ["chromium", "chrome"] as const;
  }
  if (preferredChannel === "chrome") {
    return ["chrome", "chromium"] as const;
  }
  return [preferredChannel, "chromium"] as const;
}

function shouldRetryJoinAttempt(message: string, headless: boolean, attemptIndex: number, totalAttempts: number) {
  if (!headless || attemptIndex >= totalAttempts - 1) {
    return false;
  }

  const normalized = message.toLowerCase();
  const retryableFragments = [
    "meet blocked this session before join",
    "could not find meet join button",
    "goto: timeout",
    "net::err",
    "navigation timeout",
    "could not launch browser context"
  ];

  return retryableFragments.some((fragment) => normalized.includes(fragment));
}

function getRetryDelayMs(attemptIndex: number) {
  return 1_200 + attemptIndex * 800;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBooleanEnv(name: string, fallback: boolean) {
  const raw = String(process.env[name] ?? "")
    .trim()
    .toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
    return true;
  }
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return false;
  }
  return fallback;
}

function normalizeText(value: string) {
  return (value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeChannel(value: string) {
  const normalized = value.trim().toLowerCase();
  switch (normalized) {
    case "chromium":
    case "chrome":
    case "chrome-beta":
    case "chrome-dev":
    case "chrome-canary":
    case "msedge":
    case "msedge-beta":
    case "msedge-dev":
    case "msedge-canary":
      return normalized as BrowserChannel;
    default:
      return "chrome";
  }
}
