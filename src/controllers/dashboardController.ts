import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import { prisma } from '../config/db.js';
import { getVisibleCases } from '../services/accessService.js';

export const getDashboardStats = async (req: AuthenticatedRequest, res: Response) => {
  try {
    // Statistics are computed only over the cases this user may see (clients: their own case only).
    const allCases = await getVisibleCases(req.user!);
    const visibleIds = allCases.map((c: any) => c.id);
    const allTasks = visibleIds.length
      ? await prisma.task.findMany({ where: { caseId: { in: visibleIds } } })
      : [];

    const activeCases = allCases.length;
    const inReview = allCases.filter(c => c.currentStage === 4).length;
    
    // Risk level filter: medium and high flag rates
    const rfeCases = allCases.filter(c => c.riskLevel === 'high' || c.riskLevel === 'medium').length;

    // Funnel stage distribution
    const funnel = {
      intake: allCases.filter(c => c.currentStage === 1).length,
      strategy: allCases.filter(c => c.currentStage === 2).length,
      forms: allCases.filter(c => c.currentStage === 3).length,
      drafting: allCases.filter(c => c.currentStage === 4).length,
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
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

export const getDashboardNotifications = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const role = (req.user?.role || '').toLowerCase();

    // Admins see firm-wide activity; everyone else only activity on cases they may access.
    let allowedCaseIds: string[] | null = null;
    if (role !== 'admin' && role !== 'superadmin') {
      allowedCaseIds = (await getVisibleCases(req.user!)).map((c: any) => c.id);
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
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
