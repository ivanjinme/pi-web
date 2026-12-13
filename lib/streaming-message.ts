import type { ClientMessageUpdateEvent } from "./agent-event-wire";
import { normalizeToolCalls } from "./normalize";
import type {
  AgentMessage,
  AssistantContentBlock,
  AssistantMessage,
  UserMessage,
} from "./types";

export type ClientAssistantMessageEvent =
  ClientMessageUpdateEvent["assistantMessageEvent"];

export interface StreamingState {
  isStreaming: boolean;
  streamingMessage: AssistantMessage | null;
}

export type StreamAction =
  | { type: "start" }
  | { type: "snapshot"; message: AgentMessage }
  | { type: "delta"; event: ClientAssistantMessageEvent }
  | { type: "end" };

export const INITIAL_STREAMING_STATE: StreamingState = {
  isStreaming: false,
  streamingMessage: null,
};

export function reconcileUserMessage(
  messages: AgentMessage[],
  optimistic: UserMessage | null,
  delivered: UserMessage,
  previousTurn?: Pick<UserMessage, "settledFiles" | "fileChangeRanges">,
): AgentMessage[] {
  // 用本次本地气泡的对象身份确认，系统更新和同文队列消息都不影响匹配。
  const index = optimistic ? messages.indexOf(optimistic) : -1;
  const next = index === -1 ? [...messages, delivered] : messages.map((message, i) => i === index ? delivered : message);
  if (!previousTurn?.settledFiles) return next;
  const previous = next.findLastIndex((message, i) => i < (index === -1 ? messages.length : index) && message.role === "user");
  const message = next[previous];
  if (message?.role === "user") next[previous] = { ...message, ...previousTurn };
  return next;
}

function updateContentBlock(
  state: StreamingState,
  contentIndex: number,
  update: (current: AssistantContentBlock | undefined) => AssistantContentBlock | null,
): StreamingState {
  const message = state.streamingMessage;
  if (!message || !Number.isInteger(contentIndex) || contentIndex < 0) return state;

  const content = [...message.content];
  const nextBlock = update(content[contentIndex]);
  if (!nextBlock) return state;
  content[contentIndex] = nextBlock;
  return {
    isStreaming: true,
    streamingMessage: { ...message, content },
  };
}

function applyDelta(
  state: StreamingState,
  event: ClientAssistantMessageEvent,
): StreamingState {
  switch (event.type) {
    case "text_start":
    case "text_delta":
    case "text_end":
      return updateContentBlock(state, event.contentIndex, (current) => {
        const block = current?.type === "text" ? current : undefined;
        if (!block && event.type === "text_delta") return null;
        const previousText = block?.text ?? "";
        return {
          ...block,
          type: "text",
          text: event.type === "text_end" ? event.content : previousText + (event.type === "text_delta" ? event.delta : ""),
          ...(event.textPhase ? { textPhase: event.textPhase } : {}),
        };
      });
    case "thinking_start":
      return updateContentBlock(state, event.contentIndex, (current) => (
        current?.type === "thinking" ? current : { type: "thinking", thinking: "" }
      ));
    case "thinking_delta":
      return updateContentBlock(state, event.contentIndex, (current) => (
        current?.type === "thinking"
          ? { ...current, thinking: current.thinking + event.delta }
          : null
      ));
    case "thinking_end":
      return updateContentBlock(state, event.contentIndex, (current) => ({
        ...(current?.type === "thinking" ? current : {}),
        type: "thinking",
        thinking: event.content,
      }));
    case "toolcall_end":
      return updateContentBlock(state, event.contentIndex, () => ({
        type: "toolCall",
        toolCallId: event.toolCall.id,
        toolName: event.toolCall.name,
        input: event.toolCall.arguments,
      }));
    default:
      return state;
  }
}

export function streamReducer(
  state: StreamingState,
  action: StreamAction,
): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "snapshot": {
      const message = normalizeToolCalls(action.message);
      return message.role === "assistant"
        ? { isStreaming: true, streamingMessage: message }
        : state;
    }
    case "delta":
      return applyDelta(state, action.event);
    case "end":
      return INITIAL_STREAMING_STATE;
    default:
      return state;
  }
}
