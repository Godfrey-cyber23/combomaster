// backend/seed-meal-plans.js
// Run: node backend/seed-meal-plans.js
// Creates meal plans directly in Firestore, skipping HTTP/auth entirely.

const path = require('path');
const fs = require('fs');

// ── Load firebase-admin (v10+ compatible) ──
let initializeApp, cert, getFirestore;
try {
  ({ initializeApp, cert } = require('firebase-admin/app'));
  ({ getFirestore } = require('firebase-admin/firestore'));
} catch {
  const admin = require('firebase-admin');
  initializeApp = admin.initializeApp;
  cert = admin.credential?.cert;
  getFirestore = admin.firestore;
}

const keyPath = path.resolve(__dirname, './secrets/firebase-service-account.json');
if (!fs.existsSync(keyPath)) {
  console.error('❌ Service account not found at:', keyPath);
  process.exit(1);
}

initializeApp({ credential: cert(require(keyPath)) });

/* ═══════════════════════════════════════════════════════════
   CRITICAL: Your project's Firestore database is named `default`
   (no parentheses), NOT `(default)`.

   Confirmed via:
     gcloud firestore databases list --project=combomaster-fitness
     → name: projects/combomaster-fitness/databases/default

   getFirestore() with no arg defaults to `(default)` → 5 NOT_FOUND.
   So we pass the real database ID explicitly.
   ═══════════════════════════════════════════════════════════ */
const DB_ID = 'default';
const db = getFirestore(undefined, DB_ID);

console.log('Connecting to Firestore database:', DB_ID);

/* ═══════════════════════════════════════════════════════════
   YOUR MEAL PLAN DATA — edit freely, re-run to update
   Uses Cloudinary URLs from your `xfcqi4ts` cloud.
   Each `id` is fixed so re-running updates instead of duplicates.
   ═══════════════════════════════════════════════════════════ */
const MEAL_PLANS = [
  {
    id: 1,
    type: 'meal',
    name: 'Weight Loss Meal Plan',
    description: 'Calorie-controlled meals with balanced macros for sustainable fat loss.',
    image_url: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1793988397/Meal_prep.jpg',
    price: 29,
    price_unit: 'one-time',
    tag: 'Weight Loss',
    tag_color: 'green',
    features: [
      '7-day meal schedule',
      'Calorie & macro breakdown',
      'Shopping lists included',
      'Weekly progress tracking'
    ],
    items: [
      { name: 'Grilled Chicken Salad', calories: 420, protein_g: 38, carbs_g: 20, fat_g: 18 },
      { name: 'Greek Yogurt Bowl',      calories: 280, protein_g: 22, carbs_g: 30, fat_g: 6  },
      { name: 'Salmon & Vegetables',    calories: 480, protein_g: 42, carbs_g: 25, fat_g: 22 }
    ],
    featured: false,
    is_active: true,
    sort_order: 10
  },
  {
    id: 2,
    type: 'meal',
    name: 'Muscle Gain Meal Plan',
    description: 'High-protein surplus meals to fuel muscle growth and recovery.',
    image_url: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1793988397/muscle-gain.jpg',
    price: 35,
    price_unit: 'one-time',
    tag: 'Muscle Gain',
    tag_color: 'blue',
    features: [
      'High-protein recipes',
      'Pre & post workout meals',
      'Supplement guidance',
      'Mass-building meal timing'
    ],
    items: [
      { name: 'Steak & Sweet Potato', calories: 720, protein_g: 55, carbs_g: 65, fat_g: 22 },
      { name: 'Protein Oatmeal',      calories: 520, protein_g: 35, carbs_g: 60, fat_g: 12 },
      { name: 'Chicken & Rice Bowl',  calories: 680, protein_g: 52, carbs_g: 75, fat_g: 14 }
    ],
    featured: true,
    is_active: true,
    sort_order: 20
  },
  {
    id: 3,
    type: 'meal',
    name: 'Competition Diet',
    description: 'Peak week protocols, carb loading, and stage-ready nutrition.',
    image_url: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1793988397/competition.jpg',
    price: 79,
    price_unit: 'one-time',
    tag: 'Competition',
    tag_color: 'gold',
    features: [
      'Peak week protocol',
      'Carb cycling schedule',
      'Coach support included',
      'Show-day meal timing'
    ],
    items: [
      { name: 'Lean White Fish',  calories: 380, protein_g: 48, carbs_g: 5,  fat_g: 6  },
      { name: 'Asparagus & Egg Whites', calories: 220, protein_g: 28, carbs_g: 4, fat_g: 4 },
      { name: 'Carb Load Rice',   calories: 640, protein_g: 12, carbs_g: 130, fat_g: 3 }
    ],
    featured: true,
    is_active: true,
    sort_order: 30
  },
  {
    id: 4,
    type: 'meal',
    name: 'Healthy Lifestyle Plan',
    description: 'Balanced nutrition for everyday wellness and weight maintenance.',
    image_url: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1793988397/lifestyle.jpg',
    price: 25,
    price_unit: 'one-time',
    tag: 'Lifestyle',
    tag_color: 'emerald',
    features: [
      'Balanced macros',
      'Family-friendly options',
      'Meal prep guides',
      'Flexible recipes'
    ],
    items: [
      { name: 'Mediterranean Bowl', calories: 520, protein_g: 28, carbs_g: 55, fat_g: 20 },
      { name: 'Veggie Stir Fry',    calories: 380, protein_g: 18, carbs_g: 48, fat_g: 12 },
      { name: 'Overnight Oats',     calories: 340, protein_g: 15, carbs_g: 52, fat_g: 9 }
    ],
    featured: false,
    is_active: true,
    sort_order: 40
  },
  {
    id: 5,
    type: 'meal',
    name: 'Customized Meal Plan',
    description: 'Fully personalized meal plan built around your dietary preferences, allergies, schedule, and specific fitness goals. Includes weekly adjustments.',
    image_url: 'https://res.cloudinary.com/xfcqi4ts/image/upload/v1793988397/custom-plan.jpg',
    price: 59,
    price_unit: 'month',
    tag: 'Most Popular',
    tag_color: 'purple',
    features: [
      'Personalized to your goals & preferences',
      'Weekly adjustments & check-ins',
      'Direct coach communication',
      'Recipe book included'
    ],
    items: [
      { name: 'Personalized Breakfast', calories: 400, protein_g: 25, carbs_g: 45, fat_g: 12 },
      { name: 'Personalized Lunch',     calories: 550, protein_g: 38, carbs_g: 55, fat_g: 18 },
      { name: 'Personalized Dinner',    calories: 600, protein_g: 42, carbs_g: 58, fat_g: 20 }
    ],
    featured: true,
    is_active: true,
    sort_order: 50
  }
];

/* ═══════════════════════════════════════════════════════════
   Write to Firestore
   ═══════════════════════════════════════════════════════════ */
(async () => {
  console.log('\n═══════════════════════════════════════');
  console.log('  SEEDING MEAL PLANS');
  console.log('═══════════════════════════════════════\n');

  const collection = db.collection('plans');
  let created = 0, updated = 0, failed = 0;

  for (const plan of MEAL_PLANS) {
    try {
      const ref = collection.doc(String(plan.id));
      const snap = await ref.get();
      const now = new Date();

      if (snap.exists) {
        await ref.set({
          ...plan,
          updated_at: now
        }, { merge: true });
        updated++;
        console.log(`  ✓ Updated:  ${plan.name}`);
      } else {
        await ref.set({
          ...plan,
          created_at: now,
          updated_at: now
        });
        created++;
        console.log(`  ✓ Created:  ${plan.name}`);
      }
    } catch (err) {
      failed++;
      console.error(`  ✗ Failed:  ${plan.name}`);
      console.error(`     ${err.message}`);
    }
  }

  console.log('\n───────────────────────────────────────');
  console.log(`  Created: ${created}   Updated: ${updated}   Failed: ${failed}`);
  console.log('───────────────────────────────────────\n');

  // Verify
  const all = await collection.where('type', '==', 'meal').get();
  console.log(`Total meal plans in Firestore: ${all.size}\n`);
  all.forEach(doc => {
    const d = doc.data();
    console.log(`  #${doc.id}  ${(d.name || '').padEnd(28)} $${d.price}  ${d.tag || '(no tag)'}`);
  });
  console.log('');

  process.exit(failed > 0 ? 1 : 0);
})().catch(err => {
  console.error('\n❌ FATAL:', err.message);
  console.error(err.stack);
  process.exit(1);
});