import { runSecretCommand, type RunSecretCommand } from "./native-command.js";
import { WorkspaceSecretScope } from "./scope.js";
import { SecretStoreError, type SecretStore } from "./store.js";

const service = "com.agent-evaluation-harness.credentials.v1";
const maxBytes = 32 * 1024;
type CommandResult = Awaited<ReturnType<RunSecretCommand>>;

export class LinuxSecretStore implements SecretStore {
  constructor(
    private readonly scope: WorkspaceSecretScope,
    private readonly command: RunSecretCommand = runSecretCommand,
  ) {}
  allocate() {
    return this.scope.allocate();
  }
  owns(reference: string) {
    return this.scope.owns(reference);
  }
  private attributes(account: string) {
    return ["service", service, "account", account];
  }
  private noUnlockedMatch(result: CommandResult): boolean {
    // Locked items can also yield no result; only a search can establish absence.
    return result.code === 1 && !result.stdout && !result.stderr;
  }
  private async requireAbsent(account: string): Promise<void> {
    // search includes locked item metadata without attempting another unlock.
    const result = await this.command({
      executable: "/usr/bin/secret-tool",
      args: ["search", "--all", ...this.attributes(account)],
    });
    if (result.code !== 0) this.failure(result);
    if (result.stdout.length)
      throw new SecretStoreError(
        "access_denied",
        "The saved Linux credential is locked or could not be removed. Unlock your login keyring and grant access, then retry.",
      );
  }
  private failure(result: CommandResult): never {
    if (
      /(?:AccessDenied|IsLocked|access denied|denied|locked|dismissed|cancelled|canceled)/i.test(
        result.stderr,
      )
    )
      throw new SecretStoreError(
        "access_denied",
        "Linux credential storage is locked or access was denied. Unlock your login keyring and grant access, then retry.",
      );
    throw new SecretStoreError(
      "unavailable",
      "Linux credential storage could not complete the request. Install secret-tool, check that your desktop Secret Service is running, and retry.",
    );
  }
  async read(reference: string): Promise<string> {
    const { account } = await this.scope.require(reference);
    const result = await this.command({
      executable: "/usr/bin/secret-tool",
      args: ["lookup", ...this.attributes(account)],
    });
    if (this.noUnlockedMatch(result)) {
      await this.requireAbsent(account);
      throw new SecretStoreError(
        "missing",
        "The saved Linux credential is missing. Enter the credential again.",
      );
    }
    if (result.code !== 0) this.failure(result);
    const encoded = result.stdout;
    const bytes = Buffer.from(encoded, "base64");
    const value = bytes.toString("utf8");
    if (
      !value.length ||
      bytes.length > maxBytes ||
      Buffer.from(value).toString("base64") !== encoded
    )
      throw new SecretStoreError(
        "invalid",
        "The saved Linux credential has an invalid format. Enter the credential again.",
      );
    return value;
  }
  async write(reference: string, value: string): Promise<void> {
    const { account } = await this.scope.require(reference);
    if (!value.length || Buffer.byteLength(value) > maxBytes)
      throw new SecretStoreError(
        "invalid",
        "The credential must be nonempty and no larger than 32 KiB.",
      );
    const result = await this.command({
      executable: "/usr/bin/secret-tool",
      args: [
        "store",
        "--label=Agent Evaluation Harness credential",
        ...this.attributes(account),
      ],
      // Piped stdin is read to EOF; encoding preserves arbitrary credential text.
      input: Buffer.from(value).toString("base64"),
    });
    if (result.code !== 0) this.failure(result);
    if ((await this.read(reference)) !== value)
      throw new SecretStoreError(
        "unavailable",
        "Linux credential storage could not verify the saved credential.",
      );
  }
  async delete(reference: string): Promise<void> {
    const { account } = await this.scope.require(reference);
    const result = await this.command({
      executable: "/usr/bin/secret-tool",
      args: ["clear", ...this.attributes(account)],
    });
    if (result.code !== 0 && !this.noUnlockedMatch(result))
      this.failure(result);
    // clear only removes unlocked matches, so success alone cannot confirm cleanup.
    await this.requireAbsent(account);
  }
}

export function createLinuxSecretStore(directory: string): SecretStore {
  return new LinuxSecretStore(new WorkspaceSecretScope(directory));
}
