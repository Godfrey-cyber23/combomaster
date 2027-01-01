const test = require('node:test');
const assert = require('node:assert/strict');
const {
  adaptPlanForMember,
  createMemberRecordIdempotently,
  isIdempotencyKey,
  summarizeWeeklyActivity,
  validateGoalInput,
  validateProgressInput,
  validateWorkoutInput
} = require('../src/services/member-fitness');

test('assigned plan catalogs map their saved items into member plan sections', () => {
  const meal = adaptPlanForMember({
    name: 'Balanced Meal Plan',
    items: [{ name: 'Oats', calories: 320, protein_g: 12, notes: 'Add fruit.' }]
  }, 'meal');
  assert.deepEqual(meal.days[0].meals[0], {
    name: 'Oats',
    calories: 320,
    protein_g: 12,
    carbs_g: null,
    fat_g: null,
    instructions: 'Add fruit.'
  });

  const workout = adaptPlanForMember({
    name: 'Strength Plan',
    items: [{ name: 'Squat', sets: 4, reps: 8, notes: 'Controlled descent.' }]
  }, 'workout');
  assert.deepEqual(workout.days[0].exercises[0], {
    name: 'Squat',
    sets: 4,
    reps: 8,
    duration_min: null,
    instructions: 'Controlled descent.'
  });
});

test('workout entries validate and retain actual exercise results and notes', () => {
  const parsed = validateWorkoutInput({
    workout_name: 'Strength session',
    duration_minutes: '48',
    notes: 'Good form today.',
    exercises: [{
      name: 'Bench Press',
      target_sets: 4,
      target_reps: '8-10',
      sets_completed: '4',
      reps_completed: '9',
      weight_kg: '42.5'
    }]
  });
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.value, {
    workout_name: 'Strength session',
    duration_minutes: 48,
    notes: 'Good form today.',
    exercises: [{
      name: 'Bench Press',
      target_sets: 4,
      target_reps: '8-10',
      sets_completed: 4,
      reps_completed: 9,
      weight_kg: 42.5
    }]
  });
});

test('member create requests require UUID idempotency keys', () => {
  assert.equal(isIdempotencyKey('3b241101-e2bb-4255-8caf-4136c566a962'), true);
  assert.equal(isIdempotencyKey('../other-member'), false);
  assert.equal(isIdempotencyKey(''), false);
});

test('idempotent member creates return the existing owned record on retries', async () => {
  const rows = new Map();
  const ref = { id: 'client-7-request-key' };
  const db = {
    runTransaction: (operation) => operation({
      get: async (target) => {
        const row = rows.get(target.id);
        return {
          exists: Boolean(row),
          id: target.id,
          get: (field) => row?.[field],
          data: () => row && { ...row }
        };
      },
      create: (target, record) => rows.set(target.id, { ...record })
    })
  };
  const first = await createMemberRecordIdempotently(db, ref, { id: ref.id, user_id: 7, workout_name: 'Lift' }, 7);
  const retry = await createMemberRecordIdempotently(db, ref, { id: ref.id, user_id: 7, workout_name: 'Different payload' }, 7);
  const wrongOwner = await createMemberRecordIdempotently(db, ref, { id: ref.id, user_id: 8 }, 8);

  assert.equal(first.created, true);
  assert.equal(retry.created, false);
  assert.equal(retry.record.workout_name, 'Lift');
  assert.match(wrongOwner.error, /already in use/);
  assert.equal(rows.size, 1);
});

test('progress entries preserve only supported measured body values', () => {
  const parsed = validateProgressInput({
    weight_kg: '72.4',
    body_fat_percent: '18.5',
    measurements_cm: JSON.stringify({ waist: '81', hips: 96 }),
    note: 'Morning check-in'
  });
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.value, {
    weight_kg: 72.4,
    body_fat_percent: 18.5,
    measurements_cm: { waist: 81, hips: 96 },
    note: 'Morning check-in'
  });
  assert.ok(validateProgressInput({
    weight_kg: 72,
    measurements_cm: { blood_pressure: 120 }
  }).error);
});

test('workout validation rejects invalid durations and exercise values', () => {
  assert.ok(validateWorkoutInput({ workout_name: 'Run', duration_minutes: 0 }).error);
  assert.ok(validateWorkoutInput({
    workout_name: 'Run',
    duration_minutes: 30,
    exercises: [{ name: 'Squat', reps_completed: 'many' }]
  }).error);
  assert.ok(validateWorkoutInput({
    workout_name: 'Run',
    duration_minutes: 30,
    exercises: 'not-an-array'
  }).error);
});

test('fitness goals validate measurable targets and mark reached targets complete', () => {
  const parsed = validateGoalInput({
    title: 'Run 5 km',
    unit: 'km',
    target_value: '5',
    current_value: '5',
    target_date: '2027-03-01',
    notes: 'Build up gradually.'
  });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.value.status, 'completed');
  assert.equal(parsed.value.target_value, 5);
  assert.equal(parsed.value.current_value, 5);

  assert.ok(validateGoalInput({
    title: 'Invalid date',
    unit: 'kg',
    target_value: 10,
    target_date: '2027-02-31'
  }).error);
});

test('weekly report derives only recorded activity and excludes a member own messages', () => {
  const start = new Date('2027-01-01T00:00:00Z');
  const end = new Date('2027-01-08T00:00:00Z');
  const report = summarizeWeeklyActivity({
    userId: 7,
    start,
    end,
    workouts: [
      { completed_at: '2027-01-02T10:00:00Z', duration_minutes: 30 },
      { completed_at: '2027-01-02T17:00:00Z', duration_minutes: 20 },
      { completed_at: '2027-01-04T10:00:00Z', duration_minutes: 40 }
    ],
    progress: [{ weight_kg: 70.5 }],
    goals: [{ status: 'completed', completed_at: '2027-01-05T10:00:00Z' }],
    messages: [
      { sender_id: 8, body: 'Great work.' },
      { sender_id: 7, body: 'Thanks.' }
    ]
  });
  assert.equal(report.completed_workouts, 3);
  assert.equal(report.workout_minutes, 90);
  assert.equal(report.active_days, 2);
  assert.equal(report.progress_entries, 1);
  assert.equal(report.latest_weight_kg, 70.5);
  assert.equal(report.completed_goals, 1);
  assert.equal(report.coach_feedback_count, 1);
  assert.equal(report.scheduled_workout_tracking, false);
});
