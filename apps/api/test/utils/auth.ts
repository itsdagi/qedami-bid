import request from 'supertest';
import type { Response } from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { normalizeEthiopianPhone } from '@qedami/shared';
import { PrismaService } from '../../src/infra/prisma.service';
import { ConsoleSmsProvider } from '../../src/modules/notifications/sms/console-sms.provider';
import { addisToday } from '../../src/modules/auth/age';

export const API = '/api/v1';

/** A password no list of common passwords will contain. */
export const STRONG_PASSWORD = 'Qedami-Bid-7731';

export interface RegisterOptions {
  phone: string;
  password?: string;
  dateOfBirth?: string;
  fullName?: string;
  code?: string;
  /** Status the request must answer with; omit to assert nothing. */
  status?: number;
}

/** Fixed-window counters survive between tests; most tests want a clean slate. */
export async function clearRateLimits(prisma: PrismaService): Promise<void> {
  await prisma.rateLimit.deleteMany({});
}

export function requestOtp(
  app: NestExpressApplication,
  phone: string,
  purpose: 'REGISTER' | 'RESET_PASSWORD' = 'REGISTER',
): request.Test {
  return request(app.getHttpServer())
    .post(`${API}/auth/otp/request`)
    .send({ phone, purpose, language: 'en' });
}

export function lastSmsFor(app: NestExpressApplication, phone: string): string {
  const normalised = normalizeEthiopianPhone(phone) ?? phone;
  const message = app.get(ConsoleSmsProvider).lastFor(normalised);
  if (!message) throw new Error(`No SMS was sent to ${normalised}`);
  return message.text;
}

/** Pull the six-digit code out of the message the console provider captured. */
export function otpCodeFor(app: NestExpressApplication, phone: string): string {
  const text = lastSmsFor(app, phone);
  const match = /\b(\d{6})\b/.exec(text);
  if (!match) throw new Error(`No code in the message sent to ${phone}: ${text}`);
  return match[1];
}

/** Ask for a code and read it back, bypassing the resend throttle. */
export async function freshOtp(
  app: NestExpressApplication,
  prisma: PrismaService,
  phone: string,
  purpose: 'REGISTER' | 'RESET_PASSWORD' = 'REGISTER',
): Promise<string> {
  await clearRateLimits(prisma);
  await requestOtp(app, phone, purpose).expect(200);
  return otpCodeFor(app, phone);
}

export async function register(
  app: NestExpressApplication,
  prisma: PrismaService,
  options: RegisterOptions,
): Promise<Response> {
  const code = options.code ?? (await freshOtp(app, prisma, options.phone));

  const test = request(app.getHttpServer())
    .post(`${API}/auth/register`)
    .send({
      phone: options.phone,
      code,
      fullName: options.fullName ?? 'Test Person',
      password: options.password ?? STRONG_PASSWORD,
      dateOfBirth: options.dateOfBirth ?? '1995-06-20',
      language: 'en',
      acceptTerms: true,
      confirmAdult: true,
    });

  return options.status === undefined ? test : test.expect(options.status);
}

export function login(
  app: NestExpressApplication,
  phone: string,
  password: string = STRONG_PASSWORD,
): request.Test {
  return request(app.getHttpServer()).post(`${API}/auth/login`).send({ phone, password });
}

export interface ParsedCookie {
  name: string;
  value: string;
  attributes: Record<string, string | true>;
}

export function parseSetCookies(response: Response): Map<string, ParsedCookie> {
  const raw = response.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const parsed = new Map<string, ParsedCookie>();

  for (const header of list) {
    const [pair, ...rest] = header.split('; ');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index);
    const attributes: Record<string, string | true> = {};

    for (const part of rest) {
      const eq = part.indexOf('=');
      if (eq === -1) attributes[part.toLowerCase()] = true;
      else attributes[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    }

    parsed.set(name, { name, value: pair.slice(index + 1), attributes });
  }

  return parsed;
}

/** `name=value` pairs ready for a `Cookie` request header. */
export function cookieHeader(response: Response): string[] {
  return [...parseSetCookies(response).values()]
    .filter((cookie) => cookie.value.length > 0)
    .map((cookie) => `${cookie.name}=${cookie.value}`);
}

export function cookieValue(response: Response, name: string): string {
  const cookie = parseSetCookies(response).get(name);
  if (!cookie) throw new Error(`Response did not set a ${name} cookie`);
  return cookie.value;
}

/** A `YYYY-MM-DD` birth date exactly `years` years and `extraDays` days before today in Addis. */
export function birthDateAgo(years: number, extraDays = 0): string {
  const today = addisToday(new Date());
  const date = new Date(Date.UTC(today.year - years, today.month - 1, today.day + extraDays));
  return date.toISOString().slice(0, 10);
}

/** A signed-in browser: the cookies to send back and the CSRF value to echo. */
export interface AuthedSession {
  userId: string;
  phone: string;
  password: string;
  cookies: string[];
  csrf: string;
}

/** Read the session a register, login or refresh response just handed out. */
export function sessionFrom(
  response: Response,
  phone: string,
  password: string = STRONG_PASSWORD,
): AuthedSession {
  return {
    userId: (response.body as { user?: { id: string } }).user?.id ?? '',
    phone,
    password,
    cookies: cookieHeader(response),
    csrf: cookieValue(response, 'csrf_token'),
  };
}

/** Register a brand-new account and return its session. */
export async function signUp(
  app: NestExpressApplication,
  prisma: PrismaService,
  options: RegisterOptions,
): Promise<AuthedSession> {
  const response = await register(app, prisma, { ...options, status: 201 });
  return sessionFrom(response, options.phone, options.password ?? STRONG_PASSWORD);
}

/** Log an existing account in again — a second device, or a fresh session after a change. */
export async function signIn(
  app: NestExpressApplication,
  phone: string,
  password: string = STRONG_PASSWORD,
): Promise<AuthedSession> {
  const response = await login(app, phone, password).expect(200);
  return sessionFrom(response, phone, password);
}

/** A request carrying the session cookies and the matching CSRF header. */
export function asUser(
  app: NestExpressApplication,
  session: AuthedSession,
  method: 'get' | 'post' | 'put' | 'patch' | 'delete',
  path: string,
  body?: string | object,
): request.Test {
  const test = request(app.getHttpServer())
    [method](path)
    .set('Cookie', session.cookies)
    .set('X-CSRF-Token', session.csrf);

  return body === undefined ? test : test.send(body);
}

/** Ask for a `CHANGE_PHONE` code and read it back off the console provider. */
export async function phoneChangeCode(
  app: NestExpressApplication,
  prisma: PrismaService,
  session: AuthedSession,
  newPhone: string,
): Promise<string> {
  await clearRateLimits(prisma);
  await asUser(app, session, 'post', `${API}/me/phone/start`, { newPhone }).expect(200);
  return otpCodeFor(app, newPhone);
}

/** The raw cookie value this session is carrying, e.g. `refresh_token`. */
export function sessionCookie(session: AuthedSession, name: string): string {
  const prefix = `${name}=`;
  const found = session.cookies.find((cookie) => cookie.startsWith(prefix));
  if (!found) throw new Error(`Session is not carrying a ${name} cookie`);
  return found.slice(prefix.length);
}

/**
 * Sign a member of staff in: password, then the code that password caused to be sent
 * (B12). The first call is expected to fail with 401 `STAFF_OTP_REQUIRED` — that is
 * the flow, not an error.
 */
export async function staffSignIn(
  app: NestExpressApplication,
  prisma: PrismaService,
  phone: string,
  password: string = STRONG_PASSWORD,
): Promise<AuthedSession> {
  await clearRateLimits(prisma);
  await login(app, phone, password).expect(401);

  const code = otpCodeFor(app, phone);
  const response = await request(app.getHttpServer())
    .post(`${API}/auth/login`)
    .send({ phone, password, code })
    .expect(200);

  return sessionFrom(response, phone, password);
}

/**
 * A signed-in member of staff. The role travels in the access token, so the account is
 * promoted and then signed in again — exactly what happens in real life.
 */
export async function signUpStaff(
  app: NestExpressApplication,
  prisma: PrismaService,
  phone: string,
  role: 'ADMIN' | 'SUPPORT' = 'ADMIN',
): Promise<AuthedSession> {
  const user = await signUp(app, prisma, { phone });
  await prisma.user.update({ where: { id: user.userId }, data: { role } });
  return staffSignIn(app, prisma, user.phone);
}

export async function signUpAdmin(
  app: NestExpressApplication,
  prisma: PrismaService,
  phone: string,
): Promise<AuthedSession> {
  return signUpStaff(app, prisma, phone, 'ADMIN');
}
