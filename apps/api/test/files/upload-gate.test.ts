import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUploadSlots,
  MAX_CONCURRENT_UPLOADS,
  MAX_UPLOAD_REQUEST_BYTES,
  MAX_UPLOADS_PER_USER,
  MIN_UPLOAD_BYTES_PER_WINDOW,
  UPLOAD_RATE_WINDOW_MS,
  uploadGate,
} from '../../src/files/upload-gate.js';
import { AppError } from '../../src/http/errors.js';

/** A request with only the headers the gate reads, and a response that can finish or close. */
function fakeExchange(headers: Record<string, string> = {}) {
  const req = {
    headers,
    complete: false,
    socket: { bytesRead: 500 },
    destroy: vi.fn(),
  } as unknown as Request & {
    complete: boolean;
    socket: { bytesRead: number };
    destroy: ReturnType<typeof vi.fn>;
  };
  const res = Object.assign(new EventEmitter(), { setHeader: vi.fn() }) as unknown as Response &
    EventEmitter & { setHeader: ReturnType<typeof vi.fn> };
  const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
  return { req, res, next };
}

const errorOf = (next: ReturnType<typeof vi.fn>) => next.mock.calls[0]?.[0] as AppError | undefined;

describe('createUploadSlots', () => {
  it('hands out at most `max` slots and takes them back once each', () => {
    const slots = createUploadSlots(2);
    const a = slots.tryAcquire();
    const b = slots.tryAcquire();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(slots.tryAcquire()).toBeNull();
    expect(slots.inFlight()).toBe(2);
    a?.();
    a?.(); // releasing twice frees one slot, not two
    expect(slots.inFlight()).toBe(1);
    expect(slots.tryAcquire()).not.toBeNull();
    expect(slots.tryAcquire()).toBeNull();
  });

  it('allows a small fixed number of uploads per process', () => {
    expect(MAX_CONCURRENT_UPLOADS).toBe(4);
  });
});

describe('createUploadSlots per user', () => {
  it('caps the slots one user can hold, and frees them on release', () => {
    const slots = createUploadSlots(4, 2);
    const a = slots.tryAcquire('u1');
    const b = slots.tryAcquire('u1');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(slots.tryAcquire('u1')).toBeNull();
    expect(slots.userInFlight('u1')).toBe(2);
    // Another user still gets in: u1 cannot take all the slots.
    expect(slots.tryAcquire('u2')).not.toBeNull();
    a?.();
    a?.();
    expect(slots.userInFlight('u1')).toBe(1);
    expect(slots.tryAcquire('u1')).not.toBeNull();
  });

  it('keeps the global cap on top of the per-user one', () => {
    const slots = createUploadSlots(2, 2);
    expect(slots.tryAcquire('u1')).not.toBeNull();
    expect(slots.tryAcquire('u2')).not.toBeNull();
    expect(slots.tryAcquire('u3')).toBeNull();
    expect(slots.userInFlight('u3')).toBe(0);
  });

  it('allows two simultaneous uploads per user by default', () => {
    expect(MAX_UPLOADS_PER_USER).toBe(2);
    expect(MAX_UPLOADS_PER_USER).toBeLessThan(MAX_CONCURRENT_UPLOADS);
  });
});

describe('uploadGate', () => {
  it('lets the upload through and frees its slot when the response finishes', () => {
    const slots = createUploadSlots(1);
    const { req, res, next } = fakeExchange({ 'content-length': '1000' });
    uploadGate(slots)(req, res, next);
    expect(next).toHaveBeenCalledWith();
    expect(slots.inFlight()).toBe(1);
    res.emit('finish');
    res.emit('close');
    expect(slots.inFlight()).toBe(0);
  });

  it('frees the slot when the client aborts (close without finish)', () => {
    const slots = createUploadSlots(1);
    const { req, res, next } = fakeExchange();
    uploadGate(slots)(req, res, next);
    res.emit('close');
    expect(slots.inFlight()).toBe(0);
  });

  it('answers 503 UPLOADS_BUSY with Retry-After when every slot is taken', () => {
    const slots = createUploadSlots(1);
    const held = slots.tryAcquire();
    const { req, res, next } = fakeExchange();
    uploadGate(slots)(req, res, next);
    expect(errorOf(next)).toMatchObject({ status: 503, code: 'UPLOADS_BUSY' });
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    held?.();
    expect(slots.inFlight()).toBe(0);
  });

  it('refuses a declared body above 10 MB plus the form overhead with 413, without taking a slot', () => {
    const slots = createUploadSlots(1);
    const { req, res, next } = fakeExchange({
      'content-length': String(MAX_UPLOAD_REQUEST_BYTES + 1),
    });
    uploadGate(slots)(req, res, next);
    expect(errorOf(next)).toMatchObject({ status: 413, code: 'FILE_TOO_LARGE' });
    expect(slots.inFlight()).toBe(0);
  });

  it('accepts a declared body right at the limit', () => {
    const slots = createUploadSlots(1);
    const { req, res, next } = fakeExchange({ 'content-length': String(MAX_UPLOAD_REQUEST_BYTES) });
    uploadGate(slots)(req, res, next);
    expect(next).toHaveBeenCalledWith();
  });
});

describe('uploadGate per user', () => {
  const userKeyOf = (req: Request) => (req as unknown as { uid: string }).uid;
  const asUser = (uid: string) => {
    const exchange = fakeExchange();
    Object.assign(exchange.req, { uid });
    return exchange;
  };

  it('answers 429 UPLOADS_IN_PROGRESS to a user above their cap, while others still get in', () => {
    const slots = createUploadSlots(4, 1);
    const gate = uploadGate(slots, { userKeyOf });
    const first = asUser('u1');
    gate(first.req, first.res, first.next);
    const second = asUser('u1');
    gate(second.req, second.res, second.next);
    expect(errorOf(second.next)).toMatchObject({ status: 429, code: 'UPLOADS_IN_PROGRESS' });
    expect(second.res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    const other = asUser('u2');
    gate(other.req, other.res, other.next);
    expect(other.next).toHaveBeenCalledWith();
    first.res.emit('close');
    const retry = asUser('u1');
    gate(retry.req, retry.res, retry.next);
    expect(retry.next).toHaveBeenCalledWith();
  });
});

describe('uploadGate minimum throughput', () => {
  afterEach(() => vi.useRealTimers());

  function admitted() {
    vi.useFakeTimers();
    const slots = createUploadSlots(1);
    const exchange = fakeExchange();
    uploadGate(slots)(exchange.req, exchange.res, exchange.next);
    exchange.next.mockClear();
    return { slots, ...exchange };
  }

  it('cuts a body that moves less than the minimum per window, answering 408 and freeing the slot', () => {
    const { slots, req, res, next } = admitted();
    req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW - 1;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    expect(errorOf(next)).toMatchObject({ status: 408, code: 'UPLOAD_TOO_SLOW' });
    expect(res.setHeader).toHaveBeenCalledWith('Connection', 'close');
    res.emit('finish');
    expect(req.destroy).toHaveBeenCalled();
    res.emit('close');
    expect(slots.inFlight()).toBe(0);
  });

  it('lets a body that keeps the minimum pace go on, window after window', () => {
    const { req, next } = admitted();
    for (let i = 0; i < 4; i += 1) {
      req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW;
      vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    }
    expect(next).not.toHaveBeenCalled();
  });

  it('does not cut a fast body that stalls for one full window (a cell handover)', () => {
    const { req, next } = admitted();
    req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW * 4;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    // Nothing at all during the second window: the average since admission is still above pace.
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    expect(next).not.toHaveBeenCalled();
  });

  it('cuts a body whose average since admission falls below the minimum pace', () => {
    const { req, next } = admitted();
    req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW * 2;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    // Then half the pace each window: 2.5, 3 windows' worth after windows 2 and 3 (still fine),
    // 3.5 after window 4, below the 4 windows' worth required.
    for (let i = 0; i < 2; i += 1) {
      req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW / 2;
      vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    }
    expect(next).not.toHaveBeenCalled();
    req.socket.bytesRead += MIN_UPLOAD_BYTES_PER_WINDOW / 2;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS);
    expect(errorOf(next)).toMatchObject({ status: 408, code: 'UPLOAD_TOO_SLOW' });
  });

  it('stops watching once the body is fully received', () => {
    const { req, next } = admitted();
    req.complete = true;
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS * 3);
    expect(next).not.toHaveBeenCalled();
  });

  it('stops watching when the response is over', () => {
    const { res, next } = admitted();
    res.emit('close');
    vi.advanceTimersByTime(UPLOAD_RATE_WINDOW_MS * 3);
    expect(next).not.toHaveBeenCalled();
  });

  it('asks for at least ~32 KB every 15 s', () => {
    expect(MIN_UPLOAD_BYTES_PER_WINDOW).toBe(32 * 1024);
    expect(UPLOAD_RATE_WINDOW_MS).toBe(15_000);
  });
});
