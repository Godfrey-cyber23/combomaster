function optionalNumber(value, { integer = false, min = 0, max = 10000 } = {}) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed)) || parsed < min || parsed > max) {
    return undefined;
  }
  return parsed;
}

function validateWorkoutInput(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Workout name, duration, notes, or exercises are invalid.' };
  }
  const name = typeof body.workout_name === 'string' ? body.workout_name.trim() : '';
  const duration = optionalNumber(body.duration_minutes, { integer: true, min: 1, max: 1440 });
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
  const sourceExercises = body.exercises === undefined ? [] : body.exercises;

  if (!name || name.length > 120 || duration === null || duration === undefined ||
      notes.length > 1000 || !Array.isArray(sourceExercises) || sourceExercises.length > 50) {
    return { error: 'Workout name, duration, notes, or exercises are invalid.' };
  }

  const exercises = [];
  for (const exercise of sourceExercises) {
    if (!exercise || typeof exercise !== 'object' || Array.isArray(exercise)) {
      return { error: 'Exercise details are invalid.' };
    }
    const exerciseName = typeof exercise.name === 'string' ? exercise.name.trim() : '';
    const targetSets = optionalNumber(exercise.target_sets, { integer: true, min: 1, max: 100 });
    const sets = optionalNumber(exercise.sets_completed, { integer: true, min: 1, max: 100 });
    const reps = optionalNumber(exercise.reps_completed, { integer: true, min: 1, max: 1000 });
    const weight = optionalNumber(exercise.weight_kg, { min: 0, max: 2000 });
    const targetRepsInput = exercise.target_reps;
    const targetReps = targetRepsInput == null ? null : String(targetRepsInput).trim();

    if (!exerciseName || exerciseName.length > 120 ||
        targetSets === undefined || sets === undefined || reps === undefined || weight === undefined ||
        (targetRepsInput != null && typeof targetRepsInput !== 'string' && typeof targetRepsInput !== 'number') ||
        (targetReps !== null && targetReps.length > 40)) {
      return { error: 'Exercise details are invalid.' };
    }

    exercises.push({
      name: exerciseName,
      target_sets: targetSets,
      target_reps: targetReps || null,
      sets_completed: sets,
      reps_completed: reps,
      weight_kg: weight
    });
  }

  return {
    value: {
      workout_name: name,
      duration_minutes: duration,
      notes: notes || null,
      exercises
    }
  };
}

function validateProgressInput(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Progress values are invalid.' };
  }
  const weight = optionalNumber(body.weight_kg, { min: 20, max: 500 });
  const bodyFat = optionalNumber(body.body_fat_percent, { min: 1, max: 80 });
  const note = body.note === undefined || body.note === null ? '' : body.note;
  let rawMeasurements = body.measurements_cm === undefined || body.measurements_cm === null
    ? {}
    : body.measurements_cm;
  if (typeof rawMeasurements === 'string') {
    try {
      rawMeasurements = JSON.parse(rawMeasurements);
    } catch (_error) {
      return { error: 'Progress measurements are invalid.' };
    }
  }
  const ranges = {
    waist: [20, 250],
    chest: [20, 250],
    hips: [20, 250],
    arm: [5, 100],
    thigh: [10, 150]
  };
  if (weight === null || weight === undefined || bodyFat === undefined ||
      typeof note !== 'string' || note.trim().length > 500 ||
      !rawMeasurements || typeof rawMeasurements !== 'object' || Array.isArray(rawMeasurements)) {
    return { error: 'Progress values are invalid.' };
  }

  const measurements = {};
  for (const [name, value] of Object.entries(rawMeasurements)) {
    if (!Object.hasOwn(ranges, name)) return { error: 'Progress measurements are invalid.' };
    const [min, max] = ranges[name];
    const parsed = optionalNumber(value, { min, max });
    if (parsed === undefined) return { error: 'Progress measurements are invalid.' };
    if (parsed !== null) measurements[name] = parsed;
  }
  return {
    value: {
      weight_kg: weight,
      body_fat_percent: bodyFat,
      measurements_cm: Object.keys(measurements).length ? measurements : null,
      note: note.trim() || null
    }
  };
}

function validateGoalInput(body = {}, existing = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Goal details are invalid.' };
  }
  const titleValue = Object.hasOwn(body, 'title') ? body.title : existing?.title;
  const unitValue = Object.hasOwn(body, 'unit') ? body.unit : existing?.unit;
  const targetValue = Object.hasOwn(body, 'target_value') ? body.target_value : existing?.target_value;
  const currentValue = Object.hasOwn(body, 'current_value') ? body.current_value : existing?.current_value ?? 0;
  const dateValue = Object.hasOwn(body, 'target_date') ? body.target_date : existing?.target_date ?? null;
  const notesValue = Object.hasOwn(body, 'notes') ? body.notes : existing?.notes ?? '';
  const title = typeof titleValue === 'string' ? titleValue.trim() : '';
  const unit = typeof unitValue === 'string' ? unitValue.trim() : '';
  const target = optionalNumber(targetValue, { min: Number.EPSILON, max: 1_000_000_000 });
  const current = optionalNumber(currentValue, { min: 0, max: 1_000_000_000 });
  const targetDate = dateValue === null || dateValue === '' ? null : dateValue;
  const notes = typeof notesValue === 'string' ? notesValue.trim() : '';

  if (!title || title.length > 120 || !unit || unit.length > 24 ||
      target === null || target === undefined || current === null || current === undefined ||
      (targetDate !== null && (typeof targetDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(targetDate) ||
        Number.isNaN(Date.parse(`${targetDate}T00:00:00Z`)) ||
        new Date(`${targetDate}T00:00:00Z`).toISOString().slice(0, 10) !== targetDate)) ||
      notes.length > 500) {
    return { error: 'Goal details are invalid.' };
  }

  return {
    value: {
      title,
      unit,
      target_value: target,
      current_value: current,
      target_date: targetDate,
      notes: notes || null,
      status: current >= target ? 'completed' : 'active'
    }
  };
}

function adaptPlanForMember(plan, planType) {
  if (!plan || !['meal', 'workout'].includes(planType)) return null;
  const normalized = { ...plan };
  if (Array.isArray(plan.days)) return normalized;

  const items = Array.isArray(plan.items) ? plan.items : [];
  const day = planType === 'meal'
    ? {
      name: plan.name || 'Assigned Meal Plan',
      meals: items.map((item) => ({
        name: item.name || '',
        calories: Number(item.calories) > 0 ? item.calories : null,
        protein_g: Number(item.protein_g) > 0 ? item.protein_g : null,
        carbs_g: Number(item.carbs_g) > 0 ? item.carbs_g : null,
        fat_g: Number(item.fat_g) > 0 ? item.fat_g : null,
        instructions: item.notes || ''
      }))
    }
    : {
      name: plan.name || 'Assigned Workout Plan',
      exercises: items.map((item) => ({
        name: item.name || '',
        sets: item.sets ?? null,
        reps: item.reps ?? null,
        duration_min: item.duration_min ?? null,
        instructions: item.notes || ''
      }))
    };
  return { ...normalized, days: [day] };
}

function summarizeWeeklyActivity({ workouts = [], progress = [], goals = [], messages = [], userId, start, end }) {
  const completedDays = new Set(workouts
    .map((workout) => new Date(workout.completed_at))
    .filter((date) => !Number.isNaN(date.getTime()))
    .map((date) => date.toISOString().slice(0, 10)));
  const completedGoals = goals.filter((goal) => goal.status === 'completed' &&
    goal.completed_at && new Date(goal.completed_at).getTime() >= start.getTime()).length;
  const coachFeedback = messages.filter((message) =>
    Number(message.sender_id) !== Number(userId) && message.body
  ).length;

  return {
    start_at: start.toISOString(),
    end_at: end.toISOString(),
    completed_workouts: workouts.length,
    workout_minutes: workouts.reduce((total, workout) => total + (Number(workout.duration_minutes) || 0), 0),
    active_days: completedDays.size,
    progress_entries: progress.length,
    latest_weight_kg: progress[0]?.weight_kg ?? null,
    completed_goals: completedGoals,
    coach_feedback_count: coachFeedback,
    scheduled_workout_tracking: false
  };
}

function isIdempotencyKey(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function createMemberRecordIdempotently(db, ref, record, userId) {
  return db.runTransaction(async (transaction) => {
    const existing = await transaction.get(ref);
    if (existing.exists) {
      if (Number(existing.get('user_id')) !== Number(userId)) {
        return { error: 'Request key is already in use.' };
      }
      return {
        record: { id: existing.id, ...existing.data() },
        created: false
      };
    }
    transaction.create(ref, record);
    return { record, created: true };
  });
}

module.exports = {
  isIdempotencyKey,
  adaptPlanForMember,
  createMemberRecordIdempotently,
  summarizeWeeklyActivity,
  validateGoalInput,
  validateProgressInput,
  validateWorkoutInput
};
