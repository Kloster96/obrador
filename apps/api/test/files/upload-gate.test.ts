import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  createUploadSlots,
  MAX_CONCURRENT_UPLOADS,
  MAX_UPLOAD_REQUEST_BYTES,
  uploadGate,
} from '../../src/files/upload-gate.js';
import { AppError } from '../../src/http/errors.js';

/** A request with only the headers the gate reads, and a response that can finish or close. */
function fakeExchange(headers: Record<string, string> = {}) {
  const req = { headers } as unknown as Request;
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
