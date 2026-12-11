import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherText: string): string;
}

/**
 * Fallback AES-256-GCM 加密（用于非 Electron 环境如 Vitest/CLI）。
 * 在 Electron 主进程启动时会注入基于 OS 原生 Keychain/DPAPI 的 safeStorage Cipher。
 */
function createFallbackCipher(hubRoot: string): SecretCipher {
  const keyFile = path.join(hubRoot, '.vault.key');
  const getKey = (): Buffer => {
    if (fs.existsSync(keyFile)) {
      return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
    }
    fs.mkdirSync(hubRoot, { recursive: true });
    const seed = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, seed.toString('hex'), { mode: 0o600 });
    return seed;
  };

  return {
    isAvailable: () => true,
    encrypt(plain: string): string {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `aes:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
    },
    decrypt(cipherText: string): string {
      const parts = cipherText.split(':');
      if (parts.length !== 4 || parts[0] !== 'aes') {
        throw new Error('Invalid vault cipher format');
      }
      const [, ivHex, tagHex, encHex] = parts;
      const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivHex, 'hex'));
      decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
      return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
    },
  };
}

export class SecretVault {
  private vaultPath: string;
  private cipher: SecretCipher;

  constructor(hubRoot: string, cipher?: SecretCipher) {
    this.vaultPath = path.join(hubRoot, 'secrets.vault.json');
    this.cipher = cipher && cipher.isAvailable() ? cipher : createFallbackCipher(hubRoot);
  }

  private readAll(): Record<string, string> {
    if (!fs.existsSync(this.vaultPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(this.vaultPath, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private writeAll(data: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.vaultPath), { recursive: true });
    const tmp = `${this.vaultPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.vaultPath);
  }

  set(account: string, value: string): void {
    const all = this.readAll();
    all[account] = this.cipher.encrypt(value);
    this.writeAll(all);
  }

  get(account: string): string | null {
    const all = this.readAll();
    const raw = all[account];
    if (!raw) return null;
    try {
      return this.cipher.decrypt(raw);
    } catch {
      return null;
    }
  }

  delete(account: string): void {
    const all = this.readAll();
    if (account in all) {
      delete all[account];
      this.writeAll(all);
    }
  }

  has(account: string): boolean {
    const all = this.readAll();
    return Boolean(all[account]);
  }
}

export function getDefaultHubRoot(): string {
  return process.env.AGENTHUB_HOME || path.join(os.homedir(), '.agenthub');
}
