import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../app.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { env } from '../config/env.js';
import { ParticipantModel, TripModel, UserModel } from '../models/index.js';

describe('TripLedger Auth Guards, Token Revocation & Profile Editing Guards', () => {
  const app = createApp();
  let mongod: MongoMemoryServer;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await connectDatabase(mongod.getUri());
  }, 60000);

  beforeEach(async () => {
    if (mongoose.connection.db) {
      await mongoose.connection.db.dropDatabase();
    }
  });

  afterAll(async () => {
    await disconnectDatabase();
    await mongod.stop();
  });

  it('rejects missing, non-Bearer, tampered, and expired JWT access tokens with 401', async () => {
    const missing = await request(app).get('/api/v1/auth/me');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('UNAUTHORIZED');

    const basicScheme = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', 'Basic dXNlcjpwYXNz');
    expect(basicScheme.status).toBe(401);
    expect(basicScheme.body.error.code).toBe('UNAUTHORIZED');

    const tampered = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer invalid.jwt.token');
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('TOKEN_EXPIRED');

    const expiredToken = jwt.sign(
      { userId: new mongoose.Types.ObjectId().toString(), email: 'a@b.com', name: 'A' },
      env.JWT_ACCESS_SECRET,
      { expiresIn: -10 }
    );
    const expiredRes = await request(app)
      .get('/api/v1/trips')
      .set('Authorization', `Bearer ${expiredToken}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('revokes refresh tokens on logout so old refresh tokens cannot mint new access tokens', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Krish User',
      email: 'krish@tripledger.test',
      password: 'Password123',
    });
    expect(reg.status).toBe(201);
    const { accessToken, refreshToken } = reg.body.data;

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.data.loggedOut).toBe(true);

    const reuseRes = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken });
    expect(reuseRes.status).toBe(401);
    expect(reuseRes.body.error.code).toBe('REVOKED_REFRESH_TOKEN');
  });

  it('rejects duplicate email registration (409) and weak passwords (400)', async () => {
    const weak = await request(app).post('/api/v1/auth/register').send({
      name: 'Weak User',
      email: 'weak@tripledger.test',
      password: 'passwordonly',
    });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION_ERROR');

    const first = await request(app).post('/api/v1/auth/register').send({
      name: 'Original User',
      email: 'dup@tripledger.test',
      password: 'Password123',
    });
    expect(first.status).toBe(201);

    const dup = await request(app).post('/api/v1/auth/register').send({
      name: 'Duplicate User',
      email: 'DUP@tripledger.test',
      password: 'Password123',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_EXISTS');
  });

  it('guards profile updates: validates name length, prevents email/currency mass-assignment, and syncs participant names', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Maya Tamang',
      email: 'maya@tripledger.test',
      password: 'Password123',
      phone: '9800000001',
    });
    const token = reg.body.data.accessToken as string;
    const userId = reg.body.data.user.id as string;

    const tripRes = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Langtang Trek', mode: 'FRIENDS' });
    const tripId = tripRes.body.data.trip.id as string;

    const badName = await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'M' });
    expect(badName.status).toBe(400);
    expect(badName.body.error.code).toBe('VALIDATION_ERROR');

    // Disallowed fields (email, defaultCurrency) must be rejected by strict schema
    const massAssign = await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Maya Sherpa',
        email: 'hijacked@tripledger.test',
        defaultCurrency: 'USD',
      });
    expect(massAssign.status).toBe(400);
    expect(massAssign.body.error.code).toBe('VALIDATION_ERROR');

    // Valid name/phone update succeeds and syncs participant name without touching email/currency
    const updateRes = await request(app)
      .patch('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Maya Sherpa',
        phone: '9811111111',
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.user.name).toBe('Maya Sherpa');
    expect(updateRes.body.data.user.email).toBe('maya@tripledger.test');
    expect(updateRes.body.data.user.defaultCurrency).toBe('NPR');

    const dbUser = await UserModel.findById(userId);
    expect(dbUser?.email).toBe('maya@tripledger.test');

    const participant = await ParticipantModel.findOne({ tripId, userId });
    expect(participant?.name).toBe('Maya Sherpa');

    const tripExists = await TripModel.exists({ _id: tripId });
    expect(tripExists).toBeTruthy();
  });
});
