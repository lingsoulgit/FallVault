import type { Account, SaveChoice, SaveDraft, VaultReply, VaultRequest } from '../../shared/browser.ts';

// Optional on the wire so either end can still talk to a single-space version.
export type SpaceOption = { id: number; name: string };
type SpaceLabel = { spaceId?: number; spaceName?: string };
export type SpaceAccount = Account & SpaceLabel;
export type SpaceDraft = Omit<SaveDraft, 'choices'> & {
  choices: (SaveChoice & SpaceLabel)[];
  spaces?: SpaceOption[];
  spaceId?: number;
};
export type SpaceRequest = VaultRequest & { spaceId?: number };
export type SpaceReply =
  | Exclude<VaultReply, { accounts: Account[] } | { draft: SaveDraft }>
  | (Extract<VaultReply, { accounts: Account[] }> & { spaces?: SpaceOption[]; accounts: SpaceAccount[] })
  | { draft: SpaceDraft };
