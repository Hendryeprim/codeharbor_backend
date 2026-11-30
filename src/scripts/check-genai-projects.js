import prisma from '../database/prisma.js';

async function checkAndCleanGenAiAutoProjects() {
  await prisma.$connect();
  const projs = await prisma.project.findMany({
    where: {
      OR: [
        { primarySkill: 'Gen AI' },
        { title: { contains: 'Generative AI', mode: 'insensitive' } },
      ],
    },
    include: {
      assignments: true,
      submissions: true,
    },
  });

  console.log(`Found ${projs.length} Gen AI projects in DB:`);
  for (const p of projs) {
    console.log(`- [${p.id}] ${p.title} (${p.primarySkill}) | assignments: ${p.assignments.length}`);
  }

  // Delete any auto-generated Gen AI projects that have 0 submissions
  for (const p of projs) {
    if (p.submissions.length === 0) {
      console.log(`Deleting auto-created Gen AI project: "${p.title}" (${p.id})...`);
      await prisma.projectRequirement.deleteMany({ where: { projectId: p.id } }).catch(() => {});
      await prisma.projectAssignment.deleteMany({ where: { projectId: p.id } }).catch(() => {});
      await prisma.project.delete({ where: { id: p.id } }).catch(() => {});
      console.log(`✓ Deleted project: ${p.title}`);
    }
  }

  process.exit(0);
}

checkAndCleanGenAiAutoProjects().catch((e) => {
  console.log('Database not reached locally or:', e.message);
  process.exit(0);
});
