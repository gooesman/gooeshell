import type {BackupCatalog,BackupSelection} from './backup';
import type {FontFamilyInfo} from './font-types';
import type {McpStatus} from './mcp';
import type {MaintenanceStatus,UpdateRelease} from './update';
export type ConnectionIcon = 'server' | 'cloud' | 'database' | 'router' | 'code' | 'folder';
export interface ConnectionGroup { id: string; name: string; icon: ConnectionIcon; order: number; }
export interface MoveConnectionsRequest { ids:string[]; groupId?:string; beforeId?:string; }
export interface MoveConnectionGroupRequest { id:string; beforeId?:string; }
export type CredentialRemember = 'never' | 'session' | 'persistent';
export interface JumpCredentialUpdate { remember: CredentialRemember; password?: string; passphrase?: string; updateSharedIdentity?: boolean; }
export interface CredentialUpdate { remember: CredentialRemember; password?: string; passphrase?: string; sudoPassword?: string; sudoUsesLogin: boolean; jump?: JumpCredentialUpdate; updateSharedIdentity?: boolean; }
export interface LoginIdentityReference { connectionId: string; name: string; host: string; port: number; role: 'target' | 'jump'; }
export interface LoginIdentitySummary { id: string; name: string; username: string; version: number; hasPassword: boolean; remember: 'session' | 'persistent'; references: LoginIdentityReference[]; }
export interface LoginIdentityList { identities: LoginIdentitySummary[]; secureStorageAvailable: boolean; }
export interface SaveLoginIdentityInput { id?: string; name: string; username: string; password?: string; remember: 'session' | 'persistent'; expectedVersion?: number; }
export interface PreparedSshKey { keyId: string; publicKey: string; fingerprint: string; privateKeyPath?: string; name: string; }
export interface SshKeyPushResult { installed: true; alreadyPresent: boolean; verified: boolean; verificationError?: string; verificationId?: string; }
export interface CredentialStatus { remember: CredentialRemember; hasPassword: boolean; hasPassphrase: boolean; hasSudoPassword: boolean; sudoUsesLogin: boolean; secureStorageAvailable: boolean; jump?: CredentialStatus; }
export interface JumpHostProfile {
  loginIdentityId?: string;
  id: string; name: string; host: string; port: number; username: string;
  auth: 'password' | 'key' | 'agent'; privateKeyPath?: string;
  rememberHost: boolean; reuseConnection: boolean;
}
export interface HostProfile {
  loginIdentityId?: string;
  id: string; name: string; host: string; port: number; username: string;
  auth: 'password' | 'key' | 'agent'; privateKeyPath?: string;
  rememberHost: boolean; encoding: 'utf8' | 'gb18030' | 'big5';
  groupId?: string; icon?: ConnectionIcon;
  jumpHost?: JumpHostProfile;
  shellIntegration?: boolean;
}
export type EditorPalette = 'auto' | 'graphite' | 'midnight' | 'paper';
export interface AppSettings {
  theme: 'dark' | 'light';
  editorPalette: EditorPalette;
  externalEditorPath: string;
  externalEditorByExtension: Record<string, string>;
  terminalPalette: string;
  terminalBold: boolean;
  commandMarks: 'hidden' | 'left' | 'right';
  showConnectionHistory: boolean; filesToggleIconOnly: boolean;
  fontWeight: number; chineseFontWeight: number;
  shortcutSchemaVersion: number;
  fontFamily: string; chineseFont: string; fontSize: number; lineHeight: number;
  cursorBlink: boolean; copyOnSelect: boolean; sudoPasswordSubmit: boolean;
  backgroundImage: string; backgroundOpacity: number;
  shortcuts: Record<string, string>;
}
export interface InitialState {
  profiles: HostProfile[]; settings: AppSettings; localHome: string; version: string;
  connectionHistory: ConnectionHistoryEntry[];
  hostKeyPreferences: HostKeyPreference[];
  connections: HostProfile[]; groups: ConnectionGroup[];
}
export interface ConnectionsState { profiles: HostProfile[]; connections: HostProfile[]; history: ConnectionHistoryEntry[]; groups: ConnectionGroup[]; }
export interface ConnectionHistoryEntry { profile: HostProfile; connectedAt: number; }
export interface HostKeyPreference { host: string; port: number; skipVerification: boolean; }
export interface SshSessionInfo { kind?: 'ssh'; id: string; profile: HostProfile; tabId?: string; }
export interface LocalSessionInfo { kind: 'local'; id: string; tabId?: string; name: string; shell: string; cwd: string; }
export type SessionInfo = SshSessionInfo | LocalSessionInfo;
export interface LocalShellInfo { id: string; name: string; path?: string; available: boolean; isDefault: boolean; }
export interface CreateLocalSessionRequest { shell?: string; cwd?: string; cols?: number; rows?: number; }
export interface ConnectRequest { profile: HostProfile; password?: string; passphrase?: string; skipHostKeyVerification?: boolean; credentials?: CredentialUpdate; attemptId?: string; jumpPassword?: string; jumpPassphrase?: string; skipJumpHostKeyVerification?: boolean; bridgeOnly?: boolean; autoReconnect?: boolean; bridgeHostKeyDecision?: 'once' | 'save'; }
export interface FileEntry {
  name: string; path: string; type: 'directory' | 'file' | 'symlink';
  size: number; modified: number; mode?: number; owner?: string; group?: string;
}
export interface FileListing { path: string; entries: FileEntry[]; }
export interface RemoteRequest { sessionId: string; path: string; sudoPassword?: string; elevated?: boolean; }
export interface TransferRequest {
  sessionId: string; direction: 'upload' | 'download'; source: string; destinationDir: string;
  resume: boolean; mode?: 'direct' | 'archive'; sudoPassword?: string; elevated?: boolean;
}
export interface ServerTransferRequest {
  sessionId: string; targetSessionId: string; source: string; destinationDir: string;
  route?: 'auto' | 'push' | 'pull';
}
export interface TransferInfo {
  id: string; sessionId: string; direction: 'upload' | 'download' | 'server'; name: string;
  origin?: 'manual' | 'mcp';
  targetSessionId?: string; route?: 'push' | 'pull';
  sourceName?: string; destinationName?: string; destinationDir?: string;
  source: string; destination: string; total: number; done: number;
  bytesPerSecond?: number;
  paused?: boolean;
  individuallyPaused?: boolean;
  retryAttempt?: number;
  filesDone?: number;
  filesTotal?: number;
  verification?: { done: number; total: number; method: 'sha256' | 'readback'; stage: 'resume' | 'final' };
  mode?: 'direct' | 'archive';
  state: 'queued' | 'packing' | 'checking' | 'transferring' | 'extracting' | 'completed' | 'cancelled' | 'failed';
  error?: string;
}
export interface TextFile { text: string; truncated: boolean; }
export type EditorEncoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be' | 'gb18030' | 'big5';
export type EditorLineEnding = 'lf' | 'crlf' | 'cr' | 'mixed' | 'none';
export interface EditableTextFile extends TextFile {
  encoding: EditorEncoding; lineEnding: EditorLineEnding; revision: string; size: number; bom: boolean;
}
export type TextReadRequest = RemoteRequest & { side: 'local' | 'remote'; encoding?: EditorEncoding };
export type TextWriteRequest = RemoteRequest & {
  side: 'local' | 'remote'; text: string; encoding: EditorEncoding; expectedRevision: string; bom?: boolean;
};
export interface TextWriteResult { revision: string; size: number; }
export interface ExternalEdit {
  id: string; name: string; path: string; localPath: string; connectionName: string;
  state: 'watching' | 'uploading' | 'conflict' | 'error' | 'paused';
  message: string;
}
export interface ExternalEditComparison { local: EditableTextFile; remote: EditableTextFile; }
export type ExternalEditAction = { id: string; action: 'open' | 'reveal' | 'retry' | 'finish' }
  | { id: string; action: 'upload' | 'reload'; localRevision: string; remoteRevision: string };
export interface CommandResult { output: string; exitCode: number; }
export interface CommandGroup { id: string; name: string; connectionId?: string; connectionName?: string; order: number; }
export interface SavedCommand { id: string; groupId: string; name: string; command: string; description: string; mode: 'insert' | 'execute'; confirmBeforeRun: boolean; order: number; }
export interface CommandLibrary { groups: CommandGroup[]; commands: SavedCommand[]; }
export interface SendCommandRequest { sessionId: string; commandId: string; mode: 'insert' | 'execute'; allowOtherConnection: boolean; expectedCommand: string; expectedGroupId: string; expectedConnectionId?: string; expectedConfirmBeforeRun: boolean; bracketedPaste: boolean; }
export type HostKeyDecision = 'once' | 'save' | 'reject';
export type AppEvent =
  | { type: 'connectionsChanged' }
  | { type: 'aiShow'; view: { kind: 'transfer'; transferId: string }; transfer: TransferInfo }
  | { type: 'terminal'; sessionId: string; data: string; bytes: number }
  | { type: 'sessionClosed'; sessionId: string; message: string }
  | { type: 'hostKey'; requestId: string; host: string; port: number; fingerprint: string; previousFingerprint?: string; saveAllowed?: boolean; role?: 'jump' | 'target'; via?: string }
  | { type: 'hostKeyCancelled'; requestId: string }
  | { type: 'transfer'; transfer: TransferInfo }
  | { type: 'externalEdits'; edits: ExternalEdit[] }
  | { type: 'showExternalEdits' }
  | { type: 'updateProgress'; received:number; total:number }
  | { type: 'notice'; message: string };

export interface DesktopApi {
  checkUpdate():Promise<UpdateRelease>;
  downloadUpdate(name:string):Promise<{file:string;canInstall:boolean}|null>;
  installUpdate():Promise<boolean>;
  rollbackUpdate():Promise<boolean>;
  maintenanceStatus():Promise<MaintenanceStatus>;
  cancelUpdate():Promise<void>;
  backupContents():Promise<BackupCatalog>;
  exportConfig(request:{passphrase:string;selection:BackupSelection;keyPassphrases?:Record<string,string>}):Promise<{file:string;omitted:string[];warnings:string[]}|{missing:{id:string;label:string}[]}|null>;
  chooseConfig():Promise<boolean>;
  discardConfigPreview():Promise<void>;
  previewConfig(passphrase:string):Promise<BackupCatalog>;
  importConfig(selection:BackupSelection):Promise<{added:number;skipped:number;privateKeys:number;identities:number;groups:number;commandsAdded:number;commandsSkipped:number}>;
  mcpStatus(): Promise<McpStatus>;
  setMcpEnabled(enabled: boolean): Promise<McpStatus>;
  listLoginIdentities(): Promise<LoginIdentityList>;
  saveLoginIdentity(input: SaveLoginIdentityInput): Promise<LoginIdentitySummary>;
  deleteLoginIdentity(id: string): Promise<void>;
  prepareSshKey(input: { path: string; passphrase?: string }): Promise<PreparedSshKey>;
  generateSshKey(input: { name: string; passphrase?: string }): Promise<PreparedSshKey>;
  pushSshKey(input: { profile: HostProfile; credentials?: CredentialUpdate; keyId: string; attemptId: string }): Promise<SshKeyPushResult>;
  cancelSshKeyPush(attemptId: string): Promise<void>;
  applyVerifiedSshKey(input: { verificationId: string }): Promise<HostProfile>;
  initial(): Promise<InitialState>;
  commandLibrary(): Promise<CommandLibrary>;
  saveCommandGroup(group: CommandGroup): Promise<void>;
  deleteCommandGroup(id: string): Promise<void>;
  saveCommand(command: SavedCommand): Promise<void>;
  deleteCommand(id: string): Promise<void>;
  sendCommand(request: SendCommandRequest): Promise<void>;
  saveProfile(profile: HostProfile): Promise<void>;
  deleteProfile(id: string): Promise<void>;
  connections(): Promise<ConnectionsState>;
  saveConnection(request: { profile: HostProfile; favorite: boolean; credentials?: CredentialUpdate }): Promise<HostProfile>;
  deleteConnection(id: string): Promise<void>;
  deleteHistory(id: string): Promise<void>;
  saveGroup(group: ConnectionGroup): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  moveConnections(request:MoveConnectionsRequest):Promise<void>;
  moveConnectionGroup(request:MoveConnectionGroupRequest):Promise<void>;
  credentialStatus(profile: HostProfile): Promise<CredentialStatus>;
  saveCredentials(request: { profile: HostProfile; credentials: CredentialUpdate }): Promise<void>;
  forgetCredentials(profileId: string): Promise<void>;
  forgetJumpCredentials(jump: JumpHostProfile): Promise<void>;
  sendSudoPassword(request: { sessionId: string; submit: boolean }): Promise<void>;
  connectionHistory(): Promise<ConnectionHistoryEntry[]>;
  clearConnectionHistory(): Promise<void>;
  setHostKeyPreference(preference: HostKeyPreference): Promise<void>;
  saveSettings(settings: AppSettings): Promise<void>;
  connect(request: ConnectRequest): Promise<SshSessionInfo>;
  listLocalShells(): Promise<LocalShellInfo[]>;
  createLocalSession(request?: CreateLocalSessionRequest): Promise<LocalSessionInfo>;
  cancelConnect(attemptId: string): Promise<void>;
  disconnect(sessionId: string): Promise<void>;
  confirmHostKey(requestId: string, decision: HostKeyDecision): Promise<void>;
  localList(path: string): Promise<FileListing>;
  remoteList(request: RemoteRequest): Promise<FileListing>;
  terminalCwd(request: { sessionId: string }): Promise<{ path: string; source: 'shell' | 'tmux' }>;
  chooseFiles(options: { directory?: boolean; multiple?: boolean; title?: string; defaultPath?: string }): Promise<string[]>;
  showInFolder(path: string): Promise<void>;
  transfer(request: TransferRequest): Promise<string>;
  serverTransfer(request: ServerTransferRequest): Promise<string>;
  cancelTransfer(id: string): Promise<void>;
  pauseTransfers(paused: boolean): Promise<void>;
  pauseTransfer(id: string, paused: boolean): Promise<void>;
  setTransferRate(bytesPerSecond: number): Promise<void>;
  readFile(request: RemoteRequest & { side: 'local' | 'remote' }): Promise<TextFile>;
  writeFile(request: RemoteRequest & { side: 'local' | 'remote'; text: string }): Promise<void>;
  readTextFile(request: TextReadRequest): Promise<EditableTextFile>;
  writeTextFile(request: TextWriteRequest): Promise<TextWriteResult>;
  openExternalEditor(request: { side: 'local' | 'remote'; sessionId: string; path: string }): Promise<ExternalEdit | null>;
  externalEdits(): Promise<ExternalEdit[]>;
  externalEditAction(request: ExternalEditAction): Promise<void>;
  compareExternalEdit(id: string): Promise<ExternalEditComparison>;
  saveTextCopy(request: { name: string; text: string; encoding: EditorEncoding; bom?: boolean }): Promise<string | null>;
  editorState(state: { dirty: boolean; busy: boolean }): void;
  chmod(request: RemoteRequest & { mode: number }): Promise<void>;
  runFile(request: RemoteRequest & { makeExecutable: boolean }): Promise<CommandResult>;
  mkdir(request: RemoteRequest & { side: 'local' | 'remote' }): Promise<void>;
  createFile(request: RemoteRequest & { side: 'local' | 'remote' }): Promise<void>;
  removeFile(request: RemoteRequest & { side: 'local' | 'remote'; recursive: boolean }): Promise<void>;
  rename(request: RemoteRequest & { side: 'local' | 'remote'; destination: string }): Promise<void>;
  fonts(): Promise<string[]>;
  fontCatalog(): Promise<FontFamilyInfo[]>;
  backgroundData(path: string): Promise<string>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  fullscreen(): Promise<void>;
  minimize(): void; maximize(): void; closeWindow(): void;
  terminalInput(sessionId: string, data: string): void;
  terminalBinaryInput(sessionId: string, data: string): void;
  terminalResize(sessionId: string, cols: number, rows: number): void;
  terminalAck(sessionId: string, bytes: number): void;
  pathForFile(file: File): string;
  onEvent(handler: (event: AppEvent) => void): () => void;
}
declare global { interface Window { gooeshell?: DesktopApi; } }
