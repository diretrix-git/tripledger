import { describe, expect, it } from 'vitest';
import {
  calculateExpenseShares,
  calculateTripBalances,
  distributeByWeights,
  validateExpensePayments,
  verifyLedgerInvariants,
} from '../../index.js';
import type {
  ExpenseRecord,
  FamilyEntity,
  ParticipantEntity,
  SettlementRecord,
} from '../../types/index.js';

const participants: ParticipantEntity[] = [
  {
    id: 'p_a',
    tripId: 't1',
    familyId: 'fam_1',
    name: 'Aarav',
    role: 'ORGANIZER',
    memberType: 'ADULT',
    defaultWeight: 1,
    isActive: true,
  },
  {
    id: 'p_b',
    tripId: 't1',
    familyId: 'fam_1',
    name: 'Bina',
    role: 'FAMILY_REP',
    memberType: 'ADULT',
    defaultWeight: 1,
    isActive: true,
  },
  {
    id: 'p_c',
    tripId: 't1',
    familyId: 'fam_1',
    name: 'Chiran (Child)',
    role: 'PARTICIPANT',
    memberType: 'CHILD',
    defaultWeight: 0.5,
    isActive: true,
  },
  {
    id: 'p_d',
    tripId: 't1',
    familyId: 'fam_2',
    name: 'Dipesh',
    role: 'FAMILY_REP',
    memberType: 'ADULT',
    defaultWeight: 1,
    isActive: true,
  },
  {
    id: 'p_solo',
    tripId: 't1',
    familyId: null,
    name: 'Gaurav (Solo)',
    role: 'CONTRIBUTOR',
    memberType: 'ADULT',
    defaultWeight: 1,
    isActive: true,
  },
  {
    id: 'p_inactive',
    tripId: 't1',
    familyId: 'fam_2',
    name: 'Inactive Guest',
    role: 'PARTICIPANT',
    memberType: 'ADULT',
    defaultWeight: 1,
    isActive: false,
  },
];

const families: FamilyEntity[] = [
  { id: 'fam_1', tripId: 't1', name: 'Sharma Family', representativeId: 'p_a', defaultWeight: 1 },
  { id: 'fam_2', tripId: 't1', name: 'Thapa Family', representativeId: 'p_d', defaultWeight: 1 },
];

describe('Expense Splitting Edge Cases & Guardrails', () => {
  it('breaks largest-remainder ties deterministically by canonical participantId without losing paisa', () => {
    const onePaisa = distributeByWeights(1, [
      { id: 'p_b', weight: 1 },
      { id: 'p_a', weight: 1 },
    ]);
    expect(onePaisa.get('p_a')).toBe(1);
    expect(onePaisa.get('p_b')).toBe(0);

    const weighted = calculateExpenseShares({
      amountPaisa: 100,
      splitMethod: 'WEIGHTED',
      participants: participants.slice(0, 3),
      weights: [
        { participantId: 'p_a', weight: 0.5 },
        { participantId: 'p_b', weight: 1 },
        { participantId: 'p_c', weight: 1.5 },
      ],
    });
    const byId = new Map(weighted.map((s) => [s.participantId, s.sharePaisa]));
    expect(byId.get('p_a')).toBe(17);
    expect(byId.get('p_b')).toBe(33);
    expect(byId.get('p_c')).toBe(50);
    expect(weighted.reduce((acc, s) => acc + s.sharePaisa, 0)).toBe(100);
  });

  it('rejects inactive participants in includedParticipantIds, customShares, and payments', () => {
    expect(() =>
      calculateExpenseShares({
        amountPaisa: 1000,
        splitMethod: 'SELECTIVE',
        participants,
        includedParticipantIds: ['p_a', 'p_inactive'],
      })
    ).toThrow(/not an active participant/i);

    expect(() =>
      calculateExpenseShares({
        amountPaisa: 1000,
        splitMethod: 'CUSTOM',
        participants,
        customShares: [{ participantId: 'p_inactive', amountPaisa: 1000 }],
      })
    ).toThrow(/not active/i);

    const activeIds = new Set(participants.filter((p) => p.isActive).map((p) => p.id));
    expect(() =>
      validateExpensePayments(
        1000,
        [{ participantId: 'p_inactive', amountPaisa: 1000 }],
        activeIds
      )
    ).toThrow(/does not belong to this trip/i);
  });

  it('distributes PER_FAMILY across families + solo pseudo-units and splits intra-family by member weights', () => {
    const shares = calculateExpenseShares({
      amountPaisa: 30000,
      splitMethod: 'PER_FAMILY',
      participants,
      families,
    });
    const map = new Map(shares.map((s) => [s.participantId, s.sharePaisa]));
    expect(map.get('p_a')).toBe(4000);
    expect(map.get('p_b')).toBe(4000);
    expect(map.get('p_c')).toBe(2000);
    expect(map.get('p_d')).toBe(10000);
    expect(map.get('p_solo')).toBe(10000);
    expect(map.has('p_inactive')).toBe(false);

    const weightedFamilyShares = calculateExpenseShares({
      amountPaisa: 30000,
      splitMethod: 'PER_FAMILY',
      participants,
      families,
      includedFamilyIds: ['fam_1', 'fam_2'],
      familyWeights: [
        { familyId: 'fam_1', weight: 2 },
        { familyId: 'fam_2', weight: 1 },
      ],
    });
    const fam1Total = weightedFamilyShares
      .filter((s) => s.familyId === 'fam_1')
      .reduce((acc, s) => acc + s.sharePaisa, 0);
    const fam2Total = weightedFamilyShares
      .filter((s) => s.familyId === 'fam_2')
      .reduce((acc, s) => acc + s.sharePaisa, 0);
    expect(fam1Total).toBe(20000);
    expect(fam2Total).toBe(10000);
    expect(weightedFamilyShares.some((s) => s.participantId === 'p_solo')).toBe(false);

    expect(() =>
      calculateExpenseShares({
        amountPaisa: 10000,
        splitMethod: 'PER_FAMILY',
        participants,
        families,
        includedFamilyIds: ['fam_missing'],
      })
    ).toThrow(/No valid families or members/i);
  });

  it('rejects PACKAGE rate mismatch, duplicate CUSTOM participants, and zero-sum WEIGHTED inputs', () => {
    expect(() =>
      calculateExpenseShares({
        amountPaisa: 50000,
        splitMethod: 'PACKAGE',
        participants,
        includedParticipantIds: ['p_a', 'p_b'],
        packageRatePerPersonPaisa: 30000,
      })
    ).toThrow(/must equal rate/i);

    expect(() =>
      calculateExpenseShares({
        amountPaisa: 1000,
        splitMethod: 'CUSTOM',
        participants,
        customShares: [
          { participantId: 'p_a', amountPaisa: 500 },
          { participantId: 'p_a', amountPaisa: 500 },
        ],
      })
    ).toThrow(/Duplicate participant/i);

    const customWithZero = calculateExpenseShares({
      amountPaisa: 1000,
      splitMethod: 'CUSTOM',
      participants,
      customShares: [
        { participantId: 'p_a', amountPaisa: 1000 },
        { participantId: 'p_b', amountPaisa: 0 },
      ],
    });
    expect(customWithZero).toHaveLength(1);
    expect(customWithZero[0].participantId).toBe('p_a');

    expect(() =>
      calculateExpenseShares({
        amountPaisa: 1000,
        splitMethod: 'WEIGHTED',
        participants: participants.slice(0, 2),
        weights: [
          { participantId: 'p_a', weight: 0 },
          { participantId: 'p_b', weight: 0 },
        ],
      })
    ).toThrow(/at least one participant with weight > 0/i);
  });

  it('excludes REJECTED and isDeleted expenses and REJECTED settlements from confirmed balances', () => {
    const activeExp: ExpenseRecord = {
      id: 'e_ok',
      tripId: 't1',
      title: 'Approved Dinner',
      category: 'FOOD_DRINKS',
      amountPaisa: 20000,
      isEstimated: false,
      isPackage: false,
      splitMethod: 'EQUAL',
      paymentMethod: 'CASH',
      approvalStatus: 'APPROVED',
      incurredAt: new Date().toISOString(),
      createdByParticipantId: 'p_a',
      isDeleted: false,
      payments: [{ participantId: 'p_a', amountPaisa: 20000 }],
      shares: [
        { participantId: 'p_a', familyId: 'fam_1', sharePaisa: 10000 },
        { participantId: 'p_d', familyId: 'fam_2', sharePaisa: 10000 },
      ],
    };

    const rejectedExp: ExpenseRecord = {
      ...activeExp,
      id: 'e_rej',
      title: 'Rejected Claim',
      approvalStatus: 'REJECTED',
    };

    const deletedExp: ExpenseRecord = {
      ...activeExp,
      id: 'e_del',
      title: 'Deleted Claim',
      isDeleted: true,
    };

    const rejectedSettlement: SettlementRecord = {
      id: 's_rej',
      tripId: 't1',
      settlementMode: 'INDIVIDUAL',
      fromParticipantId: 'p_d',
      toParticipantId: 'p_a',
      amountPaisa: 10000,
      paymentMethod: 'ESEWA',
      status: 'REJECTED',
      settledAt: new Date().toISOString(),
      reportedByParticipantId: 'p_d',
    };

    const activeParticipants = participants.filter((p) => p.isActive);
    const ledger = calculateTripBalances(
      activeParticipants,
      families,
      [activeExp, rejectedExp, deletedExp],
      [rejectedSettlement]
    );

    expect(ledger.totalApprovedExpensePaisa).toBe(20000);
    expect(ledger.totalConfirmedSettlementPaisa).toBe(0);
    expect(
      ledger.individualBalances.find((b) => b.participantId === 'p_a')!.outstandingBalancePaisa
    ).toBe(10000);
    expect(
      ledger.individualBalances.find((b) => b.participantId === 'p_d')!.outstandingBalancePaisa
    ).toBe(-10000);

    const check = verifyLedgerInvariants(
      activeParticipants,
      families,
      [activeExp, rejectedExp, deletedExp],
      [rejectedSettlement]
    );
    expect(check.valid).toBe(true);
  });
});
