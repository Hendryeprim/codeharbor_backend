import prisma from '../database/prisma.js';

async function clearGenAiTasks() {
  try {
    console.log('Searching for Gen AI skill...');
    const genAiSkill = await prisma.skill.findUnique({
      where: { slug: 'gen-ai' },
      include: { tasks: true },
    });

    if (!genAiSkill) {
      console.log('Gen AI skill not found in database. Nothing to clear.');
      return;
    }

    console.log(`Found Gen AI skill (id: ${genAiSkill.id}) with ${genAiSkill.tasks.length} tasks.`);

    if (genAiSkill.tasks.length === 0) {
      console.log('Gen AI already has 0 tasks. No action needed.');
      return;
    }

    const deleteResult = await prisma.skillTask.deleteMany({
      where: { skillId: genAiSkill.id },
    });

    console.log(`Successfully deleted ${deleteResult.count} automatic tasks under Gen AI.`);
    console.log('Gen AI is now a clean empty skill track. Only tasks manually created by admin will be present.');
  } catch (error) {
    console.error('Error clearing Gen AI tasks:', error);
  } finally {
    await prisma.$disconnect();
  }
}

clearGenAiTasks();
