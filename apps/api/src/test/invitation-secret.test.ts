// Invitation fournisseur : la clé de signature ne doit jamais retomber sur une valeur publique.
//
// Constat d'audit : `routes/prospects.ts` dérivait sa clé de `process.env.JWT_SECRET ?? 'dev-secret-…'`,
// avec son propre repli codé en dur, alors que la route `/api/public/vendor-invite/:token` est
// publique et renvoie le nom, la ville, le téléphone et l'adresse e-mail d'un prospect. Sans
// `JWT_SECRET`, la clé devenait une chaîne présente dans le dépôt : n'importe qui pouvait forger un
// jeton et lire ces coordonnées. Le correctif fait passer cette clé par `signingKey` (lib/auth),
// qui refuse de signer comme de vérifier en production sans secret sûr.
//
// Découpage volontaire :
//   * les refus en production sont vérifiés sur les fonctions de signature elles-mêmes. Passer par
//     l'API en mode production exigerait `DATABASE_URL` (le garde de configuration renvoie 503 pour
//     toutes les routes sans lui) : le test passerait alors pour la mauvaise raison. La
//     correspondance `UnsafeConfigError` → 503 est déjà couverte par `p0-config.test.ts`.
//   * le comportement de la route publique est vérifié avec un secret fort : c'est là que la
//     différence entre un jeton légitime et un jeton forgé se voit.
process.env.NODE_ENV = 'test';
process.env.PGLITE_DIR = 'memory://invitation-secret';
process.env.ADMIN_EMAILS = 'admin@afrisupply.fr';
process.env.APP_URL = 'https://afrisupply.test';
process.env.JWT_SECRET = 'a'.repeat(48);
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { SignJWT } from 'jose';
import { runMigrations } from '@afrisupply/db';
import { app } from '../app.js';
import { signVendorInvite, readVendorInvite, type VendorInvite } from '../routes/prospects.js';
import { UnsafeConfigError } from '../lib/auth.js';
import { confirmerAdresse } from './aide-comptes.js';

type Json = Record<string, any>;
const SECRET_FORT = 'a'.repeat(48);
// La chaîne publique qui servait de repli : elle est dans le dépôt, donc connue de tous.
const CLE_PUBLIQUE = new TextEncoder().encode('invite:dev-secret-change-me-in-production');

const call = async (m: string, p: string, body?: unknown, h: Record<string, string> = {}) => {
  const r = await app.request(p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Json };
};

const INVITE: VendorInvite = { pid: '00000000-0000-0000-0000-000000000000', name: 'Exofoods Rungis', city: 'Rungis', phone: '0146870000', email: 'contact@exofoods.test', contactName: 'M. Diallo' };

/** Forge un jeton d'invitation avec la clé publique de l'ancien repli. */
const forger = (v: VendorInvite) => new SignJWT({ ...v }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('30d').sign(CLE_PUBLIQUE);

/** Remet la configuration dans l'état sain après chaque essai. */
afterEach(() => { process.env.NODE_ENV = 'test'; process.env.JWT_SECRET = SECRET_FORT; });

let ADM: Record<string, string>;
let pid: string;

beforeAll(async () => {
  await runMigrations();
  const r = await call('POST', '/api/auth/register', { email: 'admin@afrisupply.fr', password: 'Plantain-Yassa-42', fullName: 'Admin', restaurantName: 'Administration', city: 'Nantes' });
  ADM = { Authorization: `Bearer ${r.json.token}` };
  await confirmerAdresse('admin@afrisupply.fr');
  const p = await call('POST', '/api/admin/prospects', { kind: 'fournisseur', name: 'Exofoods Rungis', city: 'Rungis', phone: '0146870000', email: 'contact@exofoods.test', contactName: 'M. Diallo' }, ADM);
  pid = p.json.prospect?.id ?? p.json.id;
  expect(pid).toBeTruthy();
  INVITE.pid = pid;
}, 60_000);

describe('route publique d’invitation — avec un secret fort, un jeton forgé ne donne rien', () => {
  it('sert l’invitation légitime', async () => {
    const jeton = await signVendorInvite(INVITE);
    const r = await call('GET', `/api/public/vendor-invite/${jeton}`);
    expect(r.status).toBe(200);
    expect(r.json.invite).toMatchObject({ name: 'Exofoods Rungis', city: 'Rungis', phone: '0146870000' });
  });

  it('refuse un jeton forgé avec la clé publique de l’ancien repli — sans divulguer de coordonnée', async () => {
    const forge = await forger({ ...INVITE, pid });
    expect(await readVendorInvite(forge)).toBeNull();
    const r = await call('GET', `/api/public/vendor-invite/${forge}`);
    expect(r.status).toBe(404);
    const corps = JSON.stringify(r.json);
    expect(corps).not.toContain('Exofoods');
    expect(corps).not.toContain('0146870000');
    expect(corps).not.toContain('contact@exofoods.test');
  });

  it('refuse un jeton altéré ou absurde', async () => {
    const jeton = await signVendorInvite(INVITE);
    expect((await call('GET', `/api/public/vendor-invite/${jeton}x`)).status).toBe(404);
    expect((await call('GET', '/api/public/vendor-invite/abc')).status).toBe(404);
  });

  it('le back-office génère un lien que la route publique reconnaît', async () => {
    const r = await call('POST', `/api/admin/prospects/${pid}/invite-vendor`, {}, ADM);
    expect(r.status).toBe(200);
    const jeton = String(r.json.url).split('invite=')[1];
    expect(jeton).toBeTruthy();
    expect((await call('GET', `/api/public/vendor-invite/${jeton}`)).status).toBe(200);
  });
});

describe('production sans secret sûr : refus de signer comme de vérifier, aucun repli public', () => {
  it('refuse de signer quand JWT_SECRET est absent', async () => {
    process.env.NODE_ENV = 'production'; delete process.env.JWT_SECRET;
    await expect(signVendorInvite(INVITE)).rejects.toBeInstanceOf(UnsafeConfigError);
  });

  it('refuse de signer quand JWT_SECRET est la valeur de développement connue', async () => {
    process.env.NODE_ENV = 'production'; process.env.JWT_SECRET = 'dev-secret-change-me-in-production';
    await expect(signVendorInvite(INVITE)).rejects.toBeInstanceOf(UnsafeConfigError);
  });

  it('refuse de signer quand JWT_SECRET est trop court', async () => {
    process.env.NODE_ENV = 'production'; process.env.JWT_SECRET = 'trop-court';
    await expect(signVendorInvite(INVITE)).rejects.toBeInstanceOf(UnsafeConfigError);
  });

  it('refuse de VÉRIFIER un jeton dans ces conditions, au lieu d’employer la clé publique', async () => {
    // Le jeton forgé est parfaitement valide pour la clé publique de l'ancien repli. S'il était
    // accepté ici, la correction ne vaudrait rien : c'est le cœur du constat d'audit.
    const forge = await forger(INVITE);
    process.env.NODE_ENV = 'production'; delete process.env.JWT_SECRET;
    await expect(readVendorInvite(forge)).rejects.toBeInstanceOf(UnsafeConfigError);
  });

  it('un message d’erreur explicite nomme la cause', async () => {
    process.env.NODE_ENV = 'production'; delete process.env.JWT_SECRET;
    await expect(signVendorInvite(INVITE)).rejects.toThrow(/JWT_SECRET/);
  });
});

describe('hors production : le repli de développement reste disponible', () => {
  it('signe et relit sans JWT_SECRET, pour ne pas casser le développement local', async () => {
    process.env.NODE_ENV = 'test'; delete process.env.JWT_SECRET;
    const jeton = await signVendorInvite(INVITE);
    expect(await readVendorInvite(jeton)).toMatchObject({ name: 'Exofoods Rungis', city: 'Rungis' });
  });
});
