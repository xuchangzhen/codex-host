import { isDeepStrictEqual } from "node:util";
import type {
  CreateElicitationResponse,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { AcpInteractions } from "@codexhost/adapter-acp";
import {
  HarnessOutputChannel,
  LiveHarnessCommandCatalog,
  type HarnessCommandCapability,
  type HarnessError,
  type HarnessOutput,
  type HarnessResult,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HarnessSessionState,
  type HostCommand,
  type HostThreadSnapshot,
  type HostTurnSnapshot,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
  type ModelSelectCommand,
  type ModelSelectCompleted,
  type PermissionModeSelectCommand,
  type PermissionModeSelectCompleted,
  type ThinkingSelectCommand,
  type ThinkingSelectCompleted,
  type TurnCancelAccepted,
  type TurnCancelCommand,
  type TurnOutcome,
  type TurnStartAccepted,
  type TurnStartCommand,
  type TurnSteerAccepted,
  type TurnSteerCommand,
} from "@codexhost/harness-adapter";
import { usageSessionTitle, withUsageSession } from "@codexhost/harness-adapter/usage-statistics";
import {
  harnessIdSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
} from "@codexhost/shared-contracts";
import type { DoubaoConnection } from "./connection.js";
import { DoubaoError, doubaoError, rejected } from "./errors.js";
import {
  doubaoCapabilities,
  doubaoEffortChoice,
  doubaoModelChoice,
  doubaoState,
} from "./models.js";
import { DoubaoTurnProjection } from "./projection.js";
import {
  estimateDoubaoTurnTokens,
  extractInputText,
  normalizeDoubaoUsageModel,
} from "./usage-estimate.js";
import type { DoubaoUsageLedger } from "./usage-statistics.js";

export const DOUBAO_HARNESS_ID = harnessIdSchema.parse("doubao");

/** Time a cancelled prompt may take to settle before the native process is closed. */
const CANCEL_GRACE_MS = 10_000;

interface ActiveTurn {
  command: TurnStartCommand;
  /** beforePrompt: accepted, prompt not sent; prompting: native prompt in flight; afterPrompt: settled. */
  phase: "beforePrompt" | "prompting" | "afterPrompt";
  cancelled: boolean;
  task: Promise<void>;
}

type ConfigurationCommand =
  ModelSelectCommand | ThinkingSelectCommand | PermissionModeSelectCommand;

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const CANCELLED_ELICITATION: CreateElicitationResponse = { action: "cancel" };

export class DoubaoSession implements HarnessSession {
  readonly harnessId = DOUBAO_HARNESS_ID;
  readonly initialUsage = null;
  readonly initialState: HarnessSessionState;
  readonly #channel = new HarnessOutputChannel<HarnessOutput>();
  readonly outputs = this.#channel.outputs;
  readonly #interactions = new AcpInteractions({ emit: (output) => this.#channel.emit(output) });
  readonly #catalog = new LiveHarnessCommandCatalog({
    idPrefix: "doubao.",
    builtIns: { commands: [] },
  });
  readonly #history: HostTurnSnapshot[];
  readonly #submitted = new Set<string>();
  readonly #cwd: string | undefined;
  readonly #usageLedger: DoubaoUsageLedger | undefined;
  #active: ActiveTurn | undefined;
  #configuring = false;
  #opening = true;
  #closing: Promise<void> | undefined;

  readonly commands: HarnessCommandCapability = {
    list: async () =>
      this.#closing
        ? rejected("invalidState", "Doubao session is closed")
        : { ok: true, value: this.#catalog.catalog },
    execute: async (command) => {
      if (this.#closing) return rejected("invalidState", "Doubao session is closed");
      const text = this.#catalog.promptFor(command.commandId, command.arguments?.text);
      if (text === null) return rejected("invalidRequest", "Unknown Doubao command");
      // ACP runs advertised commands as prompt text starting with `/name`.
      return this.execute({
        type: "turn.start",
        turnId: command.turnId,
        input: [{ type: "text", text }],
      });
    },
  };

  constructor(
    readonly connection: DoubaoConnection,
    history: HostTurnSnapshot[],
    readonly onClose: () => void,
    usageContext?: { cwd?: string; ledger?: DoubaoUsageLedger },
  ) {
    this.#history = history;
    this.#cwd = usageContext?.cwd;
    this.#usageLedger = usageContext?.ledger;
    this.initialState = {
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: DOUBAO_HARNESS_ID,
        nativeSessionId: connection.sessionId,
        formatVersion: 1,
      }),
      ...doubaoState(connection.info),
    };
    this.#recordConfigLabels();
    this.#backfillHistoryUsage();
    this.#updateCommands();
    connection.client = {
      stateChanged: () => this.#publishState(),
      commandsChanged: () => this.#updateCommands(),
      permission: (request) => {
        const active = this.#active;
        return active?.phase === "prompting" && !active.cancelled
          ? this.#interactions.requestPermission(request, { turnId: active.command.turnId })
          : Promise.resolve(CANCELLED_PERMISSION);
      },
      elicitation: (request) => {
        const active = this.#active;
        return active?.phase === "prompting" && !active.cancelled
          ? this.#interactions.requestElicitation(request, { turnId: active.command.turnId })
          : Promise.resolve(CANCELLED_ELICITATION);
      },
    };
    // An active Turn reports its own process failure; an idle Session faults here.
    connection.acp.failed.catch((error: unknown) => {
      if (this.#closing || this.#active) return;
      this.#channel.emit({
        kind: "event",
        event: { type: "session.faulted", error: doubaoError(error) },
      });
      void this.close().catch(() => undefined);
    });
  }

  get capabilities(): HarnessSessionCapabilities {
    return doubaoCapabilities(this.connection.info);
  }

  /** Publishes state changes from here on; open-time configuration is part of initialState. */
  opened(): void {
    this.#opening = false;
  }

  #updateCommands(): void {
    const live = this.connection.availableCommands;
    this.#catalog.update(
      live?.map(({ name, description }) => ({ name, ...(description ? { description } : {}) })) ??
        null,
    );
  }

  #publishState(): void {
    const previous = structuredClone(this.initialState);
    // Native updates carry complete lists, so stale effective values must not survive a merge.
    delete this.initialState.effectiveModel;
    delete this.initialState.effectiveThinkingOptionId;
    delete this.initialState.effectivePermissionModeId;
    Object.assign(this.initialState, doubaoState(this.connection.info));
    if (this.#opening || this.#closing || isDeepStrictEqual(previous, this.initialState)) return;
    this.#channel.emit({
      kind: "event",
      event: { type: "session.state.changed", state: structuredClone(this.initialState) },
    });
    this.#recordConfigLabels();
  }

  #usageModel(): { model?: string; label?: string } {
    const choice = doubaoModelChoice(this.connection.info);
    const rawId = choice?.current ?? this.initialState.effectiveModel?.id;
    const displayName = choice?.values.find((entry) => entry.value === rawId)?.name;
    const model = normalizeDoubaoUsageModel(rawId, displayName);
    return {
      ...(model ? { model } : {}),
      ...(model && displayName ? { label: displayName } : {}),
    };
  }

  #sessionTitle(fallbackInput?: TurnStartCommand["input"]): string | undefined {
    const firstInput = this.#history[0]?.input ?? fallbackInput;
    return firstInput ? usageSessionTitle(extractInputText(firstInput)) : undefined;
  }

  #recordConfigLabels(): void {
    if (!this.#usageLedger) return;
    const choice = doubaoModelChoice(this.connection.info);
    if (!choice?.values.length) return;
    const labels: Record<string, string> = {};
    for (const option of choice.values) {
      const normalized = normalizeDoubaoUsageModel(option.value, option.name);
      if (normalized && option.name.trim()) labels[normalized] = option.name.trim();
    }
    if (Object.keys(labels).length > 0) void this.#usageLedger.recordModelLabels(labels);
  }

  #backfillHistoryUsage(): void {
    if (!this.#usageLedger || this.#history.length === 0) return;
    const { model } = this.#usageModel();
    const title = this.#sessionTitle();
    const now = Date.now();
    const entries = [];
    for (let index = 0; index < this.#history.length; index += 1) {
      const turn = this.#history[index]!;
      const estimated = estimateDoubaoTurnTokens(
        turn.input,
        turn.items,
        this.#history.slice(0, index),
      );
      if (!estimated) continue;
      entries.push(
        withUsageSession(
          {
            id: `${this.connection.sessionId}:${turn.nativeTurnRef.nativeTurnKey}`,
            occurredAtMs: now,
            ...(model ? { model } : {}),
            inputTokens: estimated.inputTokens,
            outputTokens: estimated.outputTokens,
            ...(estimated.reasoningOutputTokens !== undefined
              ? { reasoningOutputTokens: estimated.reasoningOutputTokens }
              : {}),
          },
          { sessionId: this.connection.sessionId, cwd: this.#cwd, title },
        ),
      );
    }
    if (entries.length > 0)
      void this.#usageLedger.recordEntries(this.connection.sessionId, entries);
  }

  async readSnapshot(): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closing) return rejected("invalidState", "Doubao session is closed");
    if (this.#active || this.#configuring)
      return rejected("sessionBusy", "Doubao session is busy", true);
    return {
      ok: true,
      value: { turns: structuredClone(this.#history), state: structuredClone(this.initialState) },
    };
  }

  execute(command: TurnStartCommand): Promise<HarnessResult<TurnStartAccepted>>;
  execute(command: TurnSteerCommand): Promise<HarnessResult<TurnSteerAccepted>>;
  execute(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>>;
  execute(command: InteractionRespondCommand): Promise<HarnessResult<InteractionRespondAccepted>>;
  execute(command: ModelSelectCommand): Promise<HarnessResult<ModelSelectCompleted>>;
  execute(command: ThinkingSelectCommand): Promise<HarnessResult<ThinkingSelectCompleted>>;
  execute(
    command: PermissionModeSelectCommand,
  ): Promise<HarnessResult<PermissionModeSelectCompleted>>;
  async execute(
    command: HostCommand,
  ): Promise<
    HarnessResult<
      | TurnStartAccepted
      | TurnSteerAccepted
      | TurnCancelAccepted
      | InteractionRespondAccepted
      | ModelSelectCompleted
    >
  > {
    if (this.#closing) return rejected("invalidState", "Doubao session is closed");
    switch (command.type) {
      case "turn.steer":
        return rejected("unsupported", "Doubao ACP does not accept input into a running Turn");
      case "interaction.respond":
        return this.#interactions.respond(command);
      case "turn.cancel":
        return this.#cancel(command);
      case "turn.start":
        return this.#start(command);
      default:
        return this.configure(command);
    }
  }

  #start(command: TurnStartCommand): HarnessResult<TurnStartAccepted> {
    if (this.#active || this.#configuring)
      return rejected("sessionBusy", "Doubao session is busy", true);
    if (this.#submitted.has(command.turnId))
      return rejected("invalidState", "Doubao turn was already submitted");
    if (!command.input.some((part) => part.type === "text" && part.text.trim()))
      return rejected("invalidRequest", "Doubao requires nonempty text input");
    this.#submitted.add(command.turnId);
    const active: ActiveTurn = {
      command,
      phase: "beforePrompt",
      cancelled: false,
      task: Promise.resolve(),
    };
    this.#active = active;
    active.task = this.#run(active);
    return { ok: true, value: { turnId: command.turnId } };
  }

  async #run(active: ActiveTurn): Promise<void> {
    const { turnId, input } = active.command;
    const emit = (event: Extract<HarnessOutput, { kind: "event" }>["event"]) =>
      this.#channel.emit({ kind: "event", event });
    const projection = new DoubaoTurnProjection(turnId, emit);
    emit({ type: "turn.started", turnId });
    let outcome: TurnOutcome;
    let fault: HarnessError | undefined;
    try {
      // A cancel accepted before the prompt is written settles the Turn without native work.
      await Promise.resolve();
      if (active.cancelled) outcome = { status: "cancelled" };
      else {
        active.phase = "prompting";
        let response;
        try {
          response = await this.connection.prompt(
            input.map((part) => part.text).join("\n"),
            (notification) => projection.update(notification),
          );
        } finally {
          active.phase = "afterPrompt";
        }
        outcome =
          active.cancelled || response.stopReason === "cancelled"
            ? { status: "cancelled" }
            : response.stopReason === "end_turn"
              ? { status: "succeeded" }
              : {
                  status: "failed",
                  error: {
                    code: "nativeFailure",
                    message: `Doubao stopped: ${response.stopReason}`,
                    retryable: false,
                  },
                };
      }
    } catch (error) {
      const failure = doubaoError(error);
      if (this.connection.acp.isClosedOrFaulted && !this.#closing) fault = failure;
      outcome = active.cancelled ? { status: "cancelled" } : { status: "failed", error: failure };
    }
    this.#interactions.cancelAll();
    projection.finish(outcome);
    const key = projection.key.value;
    const priorHistory = [...this.#history];
    const nativeTurnRef = key
      ? nativeTurnRefSchema.parse({
          harnessId: DOUBAO_HARNESS_ID,
          nativeSessionId: this.connection.sessionId,
          nativeTurnKey: key,
          formatVersion: 1,
        })
      : undefined;
    if (nativeTurnRef)
      this.#history.push({ nativeTurnRef, input, items: projection.items, outcome });
    if (this.#usageLedger && (projection.items.length > 0 || outcome.status === "succeeded")) {
      const estimated = estimateDoubaoTurnTokens(input, projection.items, priorHistory);
      if (estimated) {
        const { model, label } = this.#usageModel();
        const usageEntry = withUsageSession(
          {
            id: `${this.connection.sessionId}:${key ?? `turn:${turnId}`}`,
            occurredAtMs: Date.now(),
            ...(model ? { model } : {}),
            inputTokens: estimated.inputTokens,
            outputTokens: estimated.outputTokens,
            ...(estimated.reasoningOutputTokens !== undefined
              ? { reasoningOutputTokens: estimated.reasoningOutputTokens }
              : {}),
          },
          {
            sessionId: this.connection.sessionId,
            cwd: this.#cwd,
            title: this.#sessionTitle(input),
          },
        );
        void this.#usageLedger.recordEntries(this.connection.sessionId, [usageEntry]);
        if (model && label) void this.#usageLedger.recordModelLabels({ [model]: label });
      }
    }
    this.#active = undefined;
    emit({
      type: "turn.completed",
      turnId,
      outcome,
      // A succeeded Turn without any native message or tool ID left nothing in history.
      ...(nativeTurnRef
        ? { nativeTurnRef }
        : outcome.status === "succeeded"
          ? { ephemeral: true as const }
          : {}),
    });
    if (fault) {
      emit({ type: "session.faulted", error: fault });
      void this.close().catch(() => undefined);
    }
  }

  async #cancel(command: TurnCancelCommand): Promise<HarnessResult<TurnCancelAccepted>> {
    const active = this.#active;
    if (!active || active.command.turnId !== command.turnId)
      return rejected("invalidState", "Doubao turn is not active");
    const accepted = { ok: true as const, value: { cancellationRequested: true as const } };
    if (active.cancelled) return accepted;
    active.cancelled = true;
    this.#interactions.cancelAll();
    // Only an in-flight prompt has native work to stop; afterPrompt keeps the native outcome.
    if (active.phase !== "prompting") return accepted;
    const closeQuietly = () => {
      void this.connection.close().catch(() => undefined);
    };
    const timer = setTimeout(() => {
      if (this.#active === active) closeQuietly();
    }, CANCEL_GRACE_MS);
    void active.task.finally(() => clearTimeout(timer));
    try {
      await this.connection.cancel(CANCEL_GRACE_MS);
    } catch {
      clearTimeout(timer);
      closeQuietly();
    }
    return accepted;
  }

  /** Applies one configuration change and resolves only after Doubao confirms it. */
  async configure(command: ConfigurationCommand): Promise<HarnessResult<ModelSelectCompleted>> {
    if (this.#closing) return rejected("invalidState", "Doubao session is closed");
    if (this.#configuring) return rejected("sessionBusy", "Doubao session is busy", true);
    const { info } = this.connection;
    let apply: () => Promise<boolean>;
    if (command.type === "permissionMode.select") {
      const modeId = command.permissionModeId;
      if (!info.modes?.availableModes.length)
        return rejected("unsupported", "Doubao did not advertise permission modes");
      if (!info.modes.availableModes.some(({ id }) => id === modeId))
        return rejected("invalidRequest", "Unknown Doubao permission mode");
      apply = async () => {
        await this.connection.setMode(modeId);
        return this.connection.info.modes?.currentModeId === modeId;
      };
    } else {
      const choice =
        command.type === "model.select" ? doubaoModelChoice(info) : doubaoEffortChoice(info);
      const value = command.type === "model.select" ? command.model.id : command.thinkingOptionId;
      if (!choice?.values.length)
        return rejected(
          "unsupported",
          command.type === "model.select"
            ? "Doubao did not advertise a Model selector"
            : "The current Doubao Model has no reasoning effort selector",
        );
      if (!choice.values.some((option) => option.value === value))
        return rejected("invalidRequest", "Value is not in Doubao's native catalog");
      apply = async () => {
        await this.connection.setConfigOption(choice.configId, value);
        const confirmed = this.connection.info.configOptions?.find(
          (option) => option.id === choice.configId,
        );
        return confirmed?.currentValue === value;
      };
    }
    this.#configuring = true;
    try {
      const confirmed = await apply();
      this.#publishState();
      if (!confirmed)
        throw new DoubaoError("protocolError", "Doubao did not confirm the configuration change");
      return { ok: true, value: { completed: true } };
    } catch (error) {
      return { ok: false, error: doubaoError(error) };
    } finally {
      this.#configuring = false;
    }
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      const active = this.#active;
      if (active) active.cancelled = true;
      this.#interactions.cancelAll();
      try {
        await this.connection.close();
        await active?.task;
      } catch {
        // Closing still ends outputs and releases the Session.
      } finally {
        await this.#usageLedger?.flush().catch(() => undefined);
        this.#channel.end();
        this.onClose();
      }
    })();
    return this.#closing;
  }
}
