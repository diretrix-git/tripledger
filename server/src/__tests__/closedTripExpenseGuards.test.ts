import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../app.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { ExpenseModel } from '../models/index.js';

describe('TripLedger Closed-Trip Expense Guards & Cross-Trip Isolation', () => {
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

  async function register(name: string, email: string) {
    const res = await request(app).post('/api/v1/auth/register').send({
      name,
      email,
      password: 'Password123',
    });
    expect(res.status).toBe(201);
    return {
      token: res.body.data.accessToken as string,
      userId: res.body.data.user.id as string,
    };
  }

  it('blocks expense updates, approvals/rejections, and deletions on CLOSED trips and restores mutations upon reopening', async () => {
    const org = await register('Org User', 'org.closed@t.test');
    const contrib = await register('Contrib User', 'contrib.closed@t.test');

    const tripRes = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Annapurna Closed Guard', mode: 'FAMILY', organizerFamilyName: 'Org Fam' });
    expect(tripRes.status).toBe(201);
    const tripId = tripRes.body.data.trip.id as string;
    const inviteCode = tripRes.body.data.trip.inviteCode as string;
    const orgP = tripRes.body.data.myParticipant.id as string;

    // Contrib joins via invite code (enrolls as low-privilege PARTICIPANT on fix/financial-integrity)
    const joinRes = await request(app)
      .post(`/api/v1/trips/join/${inviteCode}`)
      .set('Authorization', `Bearer ${contrib.token}`);
    expect(joinRes.status).toBe(200);
    const contribP = joinRes.body.data.participantId as string;

    // Promote contribP to CONTRIBUTOR so they can submit a pending expense
    const promoteRes = await request(app)
      .patch(`/api/v1/trips/${tripId}/participants/${contribP}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ role: 'CONTRIBUTOR' });
    expect(promoteRes.status).toBe(200);

    // Organizer creates an approved expense and a pending estimated expense
    const approvedRes = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        title: 'Lodge Booking',
        category: 'ACCOMMODATION',
        amountPaisa: 50000,
        splitMethod: 'EQUAL',
        payments: [{ participantId: orgP, amountPaisa: 50000 }],
      });
    expect(approvedRes.status).toBe(201);
    const approvedExpId = approvedRes.body.data.expense.id as string;

    const pendingRes = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses`)
      .set('Authorization', `Bearer ${contrib.token}`)
      .send({
        title: 'Pending Jeep Estimate',
        category: 'TRANSPORTATION',
        amountPaisa: 20000,
        isEstimated: true,
        splitMethod: 'EQUAL',
        payments: [{ participantId: contribP, amountPaisa: 20000 }],
      });
    expect(pendingRes.status).toBe(201);
    const pendingExpId = pendingRes.body.data.expense.id as string;

    // Force-close trip
    const closeRes = await request(app)
      .post(`/api/v1/trips/${tripId}/close`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ forceClose: true });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.data.trip.status).toBe('CLOSED');

    // 1. Creating new expense on CLOSED trip -> 400 TRIP_CLOSED
    const createClosed = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        title: 'Late Snack',
        category: 'SNACKS_WATER',
        amountPaisa: 5000,
        splitMethod: 'EQUAL',
        payments: [{ participantId: orgP, amountPaisa: 5000 }],
      });
    expect(createClosed.status).toBe(400);
    expect(createClosed.body.error.code).toBe('TRIP_CLOSED');

    // 2. Organizer metadata-only update and financial update on CLOSED trip -> 400 TRIP_CLOSED
    const patchMetaClosed = await request(app)
      .patch(`/api/v1/trips/${tripId}/expenses/${approvedExpId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ title: 'Mutated After Close' });
    expect(patchMetaClosed.status).toBe(400);
    expect(patchMetaClosed.body.error.code).toBe('TRIP_CLOSED');

    const patchAmountClosed = await request(app)
      .patch(`/api/v1/trips/${tripId}/expenses/${approvedExpId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        amountPaisa: 90000,
        payments: [{ participantId: orgP, amountPaisa: 90000 }],
      });
    expect(patchAmountClosed.status).toBe(400);
    expect(patchAmountClosed.body.error.code).toBe('TRIP_CLOSED');

    // 3. Contributor editing own pending expense on CLOSED trip -> 400 TRIP_CLOSED
    const contribPatchClosed = await request(app)
      .patch(`/api/v1/trips/${tripId}/expenses/${pendingExpId}`)
      .set('Authorization', `Bearer ${contrib.token}`)
      .send({ title: 'Contrib Mutated After Close' });
    expect(contribPatchClosed.status).toBe(400);
    expect(contribPatchClosed.body.error.code).toBe('TRIP_CLOSED');

    // 4. Approving or rejecting pending expense on CLOSED trip -> 400 TRIP_CLOSED
    const approveClosed = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses/${pendingExpId}/approve`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ approvalStatus: 'APPROVED', actualAmountPaisa: 25000 });
    expect(approveClosed.status).toBe(400);
    expect(approveClosed.body.error.code).toBe('TRIP_CLOSED');

    const rejectClosed = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses/${pendingExpId}/approve`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ approvalStatus: 'REJECTED' });
    expect(rejectClosed.status).toBe(400);
    expect(rejectClosed.body.error.code).toBe('TRIP_CLOSED');

    // 5. Soft-deleting expense on CLOSED trip -> 400 TRIP_CLOSED
    const deleteClosed = await request(app)
      .delete(`/api/v1/trips/${tripId}/expenses/${approvedExpId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(deleteClosed.status).toBe(400);
    expect(deleteClosed.body.error.code).toBe('TRIP_CLOSED');

    // Verify DB records are completely unchanged
    const approvedDoc = await ExpenseModel.findById(approvedExpId);
    const pendingDoc = await ExpenseModel.findById(pendingExpId);
    expect(approvedDoc?.title).toBe('Lodge Booking');
    expect(approvedDoc?.amountPaisa).toBe(50000);
    expect(approvedDoc?.isDeleted).toBe(false);
    expect(pendingDoc?.approvalStatus).toBe('PENDING_CONFIRMATION');
    expect(pendingDoc?.amountPaisa).toBe(20000);

    // Reopening trip restores expense edits, confirmation, and deletion
    const reopenRes = await request(app)
      .patch(`/api/v1/trips/${tripId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ status: 'ACTIVE' });
    expect(reopenRes.status).toBe(200);

    const approveReopened = await request(app)
      .post(`/api/v1/trips/${tripId}/expenses/${pendingExpId}/approve`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ approvalStatus: 'APPROVED', actualAmountPaisa: 25000 });
    expect(approveReopened.status).toBe(200);
    expect(approveReopened.body.data.expense.amountPaisa).toBe(25000);
  });

  it('rejects cross-trip expense IDs, cross-trip familyId assignments, outsider access, and disabled shareToken reads', async () => {
    const org = await register('Org Two', 'org.idor@t.test');
    const outsider = await register('Outsider', 'outsider.idor@t.test');

    const tARes = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Trip A', mode: 'FAMILY', organizerFamilyName: 'Fam A' });
    const tripA = tARes.body.data.trip.id as string;
    const shareTokenA = tARes.body.data.trip.shareToken as string;

    const tBRes = await request(app)
      .post('/api/v1/trips')
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Trip B', mode: 'FAMILY', organizerFamilyName: 'Fam B' });
    const tripB = tBRes.body.data.trip.id as string;
    const orgPB = tBRes.body.data.myParticipant.id as string;
    const famB = tBRes.body.data.families[0].id as string;

    const guestA = await request(app)
      .post(`/api/v1/trips/${tripA}/participants`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Guest A' });
    expect(guestA.status).toBe(201);
    const guestAId = guestA.body.data.participant.id as string;

    // Cross-trip familyId on updateParticipant -> 404 FAMILY_NOT_FOUND
    const crossFamily = await request(app)
      .patch(`/api/v1/trips/${tripA}/participants/${guestAId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ familyId: famB });
    expect(crossFamily.status).toBe(404);
    expect(crossFamily.body.error.code).toBe('FAMILY_NOT_FOUND');

    const expB = await request(app)
      .post(`/api/v1/trips/${tripB}/expenses`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        title: 'Trip B Expense',
        category: 'FOOD_DRINKS',
        amountPaisa: 12000,
        splitMethod: 'EQUAL',
        payments: [{ participantId: orgPB, amountPaisa: 12000 }],
      });
    const expBId = expB.body.data.expense.id as string;

    // Cross-trip expense mutations target Trip A with Trip B's expenseId -> 404 EXPENSE_NOT_FOUND
    const crossPatch = await request(app)
      .patch(`/api/v1/trips/${tripA}/expenses/${expBId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ title: 'Cross Trip Edit' });
    expect(crossPatch.status).toBe(404);

    const crossApprove = await request(app)
      .post(`/api/v1/trips/${tripA}/expenses/${expBId}/approve`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ approvalStatus: 'APPROVED' });
    expect(crossApprove.status).toBe(404);

    const crossDelete = await request(app)
      .delete(`/api/v1/trips/${tripA}/expenses/${expBId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(crossDelete.status).toBe(404);

    // Outsider blocked from reading trip -> 403 FORBIDDEN_TRIP_ACCESS
    const outsiderRead = await request(app)
      .get(`/api/v1/trips/${tripA}`)
      .set('Authorization', `Bearer ${outsider.token}`);
    expect(outsiderRead.status).toBe(403);
    expect(outsiderRead.body.error.code).toBe('FORBIDDEN_TRIP_ACCESS');

    // Disabling shareEnabled blocks public shared report -> 404 SHARED_REPORT_NOT_FOUND
    await request(app)
      .patch(`/api/v1/trips/${tripA}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ shareEnabled: false });

    const pubDisabled = await request(app).get(`/api/v1/shared/${shareTokenA}`);
    expect(pubDisabled.status).toBe(404);
    expect(pubDisabled.body.error.code).toBe('SHARED_REPORT_NOT_FOUND');
  });
});
