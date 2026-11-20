import { createContext, useContext, type ReactNode } from "react";
import { ChatAudioRepositoryContext } from "./MarkdownAudio";

const ChatRepositoryContext = createContext<string | null>(null);

export function ChatRepositoryProvider({
  repositoryPath,
  children,
}: {
  repositoryPath: string | null | undefined;
  children: ReactNode;
}) {
  const normalized = repositoryPath?.trim() || null;
  const mediaScope = normalized ?? "";
  return (
    <ChatRepositoryContext.Provider value={normalized}>
      <ChatAudioRepositoryContext.Provider value={mediaScope}>
        {children}
      </ChatAudioRepositoryContext.Provider>
    </ChatRepositoryContext.Provider>
  );
}

export function useChatRepositoryPath(): string | null {
  return useContext(ChatRepositoryContext);
}
