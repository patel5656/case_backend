import { prisma } from '../config/db.js';
export const getDashboardStats = async (req, res) => {
    try {
        const allCases = await prisma.case.findMany();
        const allTasks = await prisma.task.findMany();
        const activeCases = allCases.length;
        const inReview = allCases.filter(c => c.currentStage === 4 || (c.currentStage >= 9 && c.currentStage <= 12)).length;
        // Risk level filter: medium and high flag rates
        const rfeCases = allCases.filter(c => c.riskLevel === 'high' || c.riskLevel === 'medium').length;
        // Funnel stage distribution
        const funnel = {
            intake: allCases.filter(c => c.currentStage === 1).length,
            strategy: allCases.filter(c => c.currentStage === 2).length,
            forms: allCases.filter(c => c.currentStage === 3).length,
            drafting: allCases.filter(c => c.currentStage === 4 || (c.currentStage >= 9 && c.currentStage <= 12)).length,
            filing: allCases.filter(c => c.currentStage >= 5 && c.currentStage <= 7).length,
        };
        const pendingTasks = allTasks.filter(t => !t.completed).length;
        return res.json({
            success: true,
            data: {
                activeCasesCount: activeCases,
                inReviewCount: inReview,
                rfeCasesCount: rfeCases,
                pendingTasksCount: pendingTasks,
                funnel,
                status: 'Active On Schedule'
            }
        });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const getDashboardNotifications = async (req, res) => {
    try {
        const role = (req.user?.role || '').toLowerCase();
        const email = (req.user?.email || '').toLowerCase();
        let allowedCaseIds = null;
        if (role === 'client' && email) {
            const clientRecord = await prisma.client.findUnique({ where: { email } });
            const clientCases = clientRecord
                ? await prisma.case.findMany({ where: { clientId: clientRecord.id }, select: { id: true } })
                : [];
            allowedCaseIds = clientCases.map(c => c.id);
        }
        const caseFilter = allowedCaseIds !== null ? { caseId: { in: allowedCaseIds } } : {};
        const [recentDocs, recentMessages, pendingTasks] = await Promise.all([
            prisma.document.findMany({
                where: caseFilter,
                orderBy: { uploadedAt: 'desc' },
                take: 4,
                include: { case: { select: { caseNumber: true } } }
            }),
            prisma.message.findMany({
                where: caseFilter,
                orderBy: { id: 'desc' },
                take: 4,
                include: { case: { select: { caseNumber: true } } }
            }),
            prisma.task.findMany({
                where: { ...caseFilter, completed: false },
                take: 4
            })
        ]);
        const notifications = [
            ...recentDocs.map(doc => ({
                id: `doc-${doc.id}`,
                title: doc.status === 'Approved' || doc.status === 'Verified' ? `Document ${doc.status}` : 'New Document Upload',
                desc: `${doc.uploadedBy} uploaded ${doc.name} (${doc.case?.caseNumber || 'Case'})`,
                time: doc.uploadedAt ? new Date(doc.uploadedAt).toLocaleDateString() : 'Recent',
                type: doc.status === 'Approved' || doc.status === 'Verified' ? 'success' : 'info',
                tab: role === 'client' ? 'clientPortal' : role === 'writer' ? 'documents' : 'cases'
            })),
            ...recentMessages.map(msg => ({
                id: `msg-${msg.id}`,
                title: `Message from ${msg.senderName}`,
                desc: msg.content.length > 70 ? `${msg.content.slice(0, 70)}...` : msg.content,
                time: msg.timestamp || 'Recent',
                type: 'info',
                tab: 'communication'
            })),
            ...pendingTasks.map(task => ({
                id: `task-${task.id}`,
                title: `Pending Task (${task.priority})`,
                desc: `${task.title} — Due ${task.dueDate}`,
                time: `Stage ${task.stageId}`,
                type: task.priority === 'urgent' || task.priority === 'high' ? 'warning' : 'info',
                tab: 'tasks'
            }))
        ].slice(0, 10);
        return res.json({ success: true, data: notifications });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
