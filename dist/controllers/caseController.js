import { prisma } from '../config/db.js';
import { z } from 'zod';
const createCaseSchema = z.object({
    clientId: z.string(),
    petitionCategory: z.string().min(2).optional().default('EB-2 NIW'),
    fieldCategory: z.string().min(2).optional().default('Not Specified'),
    assignedWriter: z.string().optional().nullable(),
    assignedReviewer: z.string().optional().nullable(),
    riskLevel: z.enum(['low', 'medium', 'high']).optional().default('medium'),
    targetFilingDate: z.string().optional().nullable().transform(val => (val && val.trim().length > 0 ? val.trim() : '')),
    uscisServiceCenter: z.enum(['Nebraska (NSC)', 'Texas (TSC)']).optional().default('Nebraska (NSC)'),
    premiumProcessing: z.boolean().optional().default(false),
    title: z.string().min(2).optional(),
    priority: z.string().optional().nullable(),
    status: z.string().optional().nullable(),
    notes: z.string().optional().nullable()
});
const updateStageSchema = z.object({
    stageId: z.coerce.number().int().min(1).max(50).optional(),
    stage: z.coerce.number().int().min(1).max(50).optional(),
    newStageId: z.coerce.number().int().min(1).max(50).optional(),
    newStage: z.coerce.number().int().min(1).max(50).optional()
});
const generateUniqueCaseNumber = async (txOrPrisma, category = 'NIW') => {
    const prefix = category === 'EB-1A' ? 'EB1A' : category === 'O-1' ? 'O1' : 'NIW';
    let isUnique = false;
    let caseNumber = '';
    let counter = (await txOrPrisma.case.count()) + 1;
    while (!isUnique) {
        const formattedNum = counter < 10 ? `00${counter}` : counter < 100 ? `0${counter}` : `${counter}`;
        caseNumber = `${prefix}-2026-${formattedNum}`;
        const existing = await txOrPrisma.case.findUnique({ where: { caseNumber } });
        if (!existing) {
            isUnique = true;
        }
        else {
            counter++;
        }
    }
    return caseNumber;
};
export const formatCaseResponse = (caseItem) => {
    if (!caseItem)
        return caseItem;
    let workflowTasks = null;
    if (caseItem.notes) {
        try {
            const parsed = JSON.parse(caseItem.notes);
            if (parsed?.workflowTasks && Array.isArray(parsed.workflowTasks)) {
                workflowTasks = parsed.workflowTasks;
            }
        }
        catch { }
    }
    return {
        ...caseItem,
        workflowTasks
    };
};
export const getCases = async (req, res) => {
    const user = req.user;
    const userEmail = user?.email || '';
    const userRole = user?.role || '';
    try {
        const { search, riskLevel, uscisServiceCenter, petitionCategory, currentStage } = req.query;
        const whereClause = {};
        // 1. Role-based authorization & data isolation
        if (userRole === 'client') {
            const client = await prisma.client.findUnique({
                where: { email: userEmail }
            });
            if (client) {
                whereClause.clientId = client.id;
            }
        }
        else if (userRole === 'writer') {
            const dbUser = await prisma.user.findUnique({ where: { id: user?.id } });
            const writerName = dbUser?.name || 'Drafter';
            whereClause.OR = [
                { assignedWriter: { contains: writerName } },
                { assignedWriter: { contains: 'Drafter' } },
                { assignedWriter: { contains: 'Petition Drafter' } },
                { assignedWriter: null },
                { assignedWriter: '' }
            ];
        }
        // 2. Risk Level filter
        if (riskLevel && riskLevel !== 'all') {
            whereClause.riskLevel = String(riskLevel);
        }
        // 3. USCIS Service Center filter
        if (uscisServiceCenter && uscisServiceCenter !== 'all') {
            whereClause.uscisServiceCenter = { contains: String(uscisServiceCenter) };
        }
        // 4. Petition Category filter
        if (petitionCategory && petitionCategory !== 'all') {
            whereClause.petitionCategory = String(petitionCategory);
        }
        // 5. Stage filter
        if (currentStage && currentStage !== 'all') {
            whereClause.currentStage = Number(currentStage);
        }
        // 6. Dynamic Search query (matches candidate name, case number, endeavor field, or client email)
        if (search && String(search).trim()) {
            const searchStr = String(search).trim();
            whereClause.AND = [
                ...(whereClause.AND || []),
                {
                    OR: [
                        { caseNumber: { contains: searchStr } },
                        { fieldCategory: { contains: searchStr } },
                        { client: { name: { contains: searchStr } } },
                        { client: { email: { contains: searchStr } } }
                    ]
                }
            ];
        }
        const cases = await prisma.case.findMany({
            where: whereClause,
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            },
            orderBy: { lastUpdated: 'desc' }
        });
        return res.json({ success: true, data: cases.map(formatCaseResponse) });
    }
    catch (error) {
        console.error('[CASE DEBUG] Error in getCases:', error);
        return res.status(500).json({ success: false, error: error.message || 'Failed to fetch cases' });
    }
};
// Client-facing: returns the case belonging to the logged-in client
export const getMyCase = async (req, res) => {
    try {
        const userEmail = req.user?.email;
        if (!userEmail) {
            return res.status(401).json({ success: false, error: 'Unauthorized' });
        }
        // Find the client record matching the logged-in user's email
        const client = await prisma.client.findUnique({
            where: { email: userEmail }
        });
        if (!client) {
            // Fallback to latest case in database if client profile has matching user
            const fallbackCase = await prisma.case.findFirst({
                include: { client: true, documents: true, recommenders: true, payments: true, messages: true },
                orderBy: { lastUpdated: 'desc' }
            });
            if (!fallbackCase) {
                return res.status(404).json({ success: false, error: 'No case found' });
            }
            return res.json({ success: true, data: formatCaseResponse(fallbackCase) });
        }
        // Find the most recent case for this client
        let myCase = await prisma.case.findFirst({
            where: { clientId: client.id },
            include: { client: true, documents: true, recommenders: true, payments: true, messages: true },
            orderBy: { lastUpdated: 'desc' }
        });
        if (!myCase) {
            // Auto-create initial case for newly registered client
            const caseNumber = await generateUniqueCaseNumber(prisma, 'EB-2 NIW');
            myCase = await prisma.case.create({
                data: {
                    caseNumber,
                    clientId: client.id,
                    petitionCategory: 'EB-2 NIW',
                    fieldCategory: client.currentField || 'Proposed Endeavor',
                    riskLevel: 'medium',
                    targetFilingDate: '2026-12-31',
                    uscisServiceCenter: 'Nebraska (NSC)',
                    premiumProcessing: false,
                    currentStage: 1,
                    notes: 'Auto-initialized case for client portal'
                },
                include: { client: true, documents: true, recommenders: true, payments: true, messages: true }
            });
        }
        return res.json({ success: true, data: formatCaseResponse(myCase) });
    }
    catch (error) {
        console.error('Error in getMyCase:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const getCaseById = async (req, res) => {
    try {
        const { id } = req.params;
        const userRole = req.user?.role?.toLowerCase();
        const userEmail = req.user?.email;
        const caseItem = await prisma.case.findFirst({
            where: {
                OR: [
                    { id },
                    { caseNumber: id }
                ]
            },
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            }
        });
        if (!caseItem) {
            return res.status(404).json({ success: false, error: 'Case not found' });
        }
        if (userRole === 'client') {
            if (!userEmail) {
                return res.status(401).json({ success: false, error: 'Unauthorized: Missing user email in session' });
            }
            const client = await prisma.client.findUnique({ where: { email: userEmail } });
            if (!client || caseItem.clientId !== client.id) {
                return res.status(403).json({ success: false, error: 'Forbidden: You do not have access to this case' });
            }
        }
        return res.json({ success: true, data: formatCaseResponse(caseItem) });
    }
    catch (error) {
        console.error('Error in getCaseById:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const createCase = async (req, res) => {
    const result = createCaseSchema.safeParse(req.body);
    if (!result.success) {
        return res.status(400).json({ success: false, error: 'Validation Failed', details: result.error.errors });
    }
    const { clientId, petitionCategory, fieldCategory, assignedWriter, assignedReviewer, riskLevel, targetFilingDate, uscisServiceCenter, premiumProcessing, title, priority, status, notes } = result.data;
    try {
        const client = await prisma.client.findUnique({ where: { id: clientId } });
        if (!client) {
            return res.status(404).json({ success: false, error: 'Client not found' });
        }
        // Deduplication check: if client already has an active auto-initialized case, update it instead of creating a duplicate!
        const existingAutoCase = await prisma.case.findFirst({
            where: {
                clientId,
                OR: [
                    { notes: 'Auto-initialized case for client' },
                    { petitionCategory: petitionCategory || 'EB-2 NIW' }
                ]
            },
            orderBy: { lastUpdated: 'desc' }
        });
        if (existingAutoCase) {
            const updatedCase = await prisma.case.update({
                where: { id: existingAutoCase.id },
                data: {
                    petitionCategory: petitionCategory || existingAutoCase.petitionCategory,
                    fieldCategory: fieldCategory || title || existingAutoCase.fieldCategory,
                    assignedWriter: assignedWriter || existingAutoCase.assignedWriter,
                    assignedReviewer: assignedReviewer || existingAutoCase.assignedReviewer,
                    riskLevel: riskLevel || existingAutoCase.riskLevel,
                    targetFilingDate: targetFilingDate !== undefined ? targetFilingDate : existingAutoCase.targetFilingDate,
                    uscisServiceCenter: uscisServiceCenter || existingAutoCase.uscisServiceCenter,
                    premiumProcessing: premiumProcessing !== undefined ? Boolean(premiumProcessing) : existingAutoCase.premiumProcessing,
                    notes: notes || existingAutoCase.notes
                },
                include: {
                    client: true,
                    documents: true,
                    recommenders: true,
                    payments: true,
                    messages: true
                }
            });
            return res.status(200).json({ success: true, data: updatedCase });
        }
        const caseNumber = await generateUniqueCaseNumber(prisma, petitionCategory);
        const newCase = await prisma.case.create({
            data: {
                caseNumber,
                clientId,
                petitionCategory: petitionCategory || 'EB-2 NIW',
                fieldCategory: fieldCategory || title || 'Not Specified',
                assignedWriter: assignedWriter || null,
                assignedReviewer: assignedReviewer || null,
                riskLevel: riskLevel || 'medium',
                targetFilingDate: targetFilingDate !== undefined ? targetFilingDate : '',
                uscisServiceCenter: uscisServiceCenter || 'Nebraska (NSC)',
                premiumProcessing: Boolean(premiumProcessing),
                currentStage: 1,
                notes: notes || null
            },
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            }
        });
        return res.status(201).json({ success: true, data: newCase });
    }
    catch (error) {
        console.error('Error in createCase:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const updateCase = async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await prisma.case.findFirst({
            where: {
                OR: [{ id }, { caseNumber: id }]
            }
        });
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Case not found' });
        }
        const { petitionCategory, fieldCategory, currentStage, assignedWriter, assignedReviewer, riskLevel, targetFilingDate, uscisServiceCenter, premiumProcessing, dhanasarProngs, eb1aCriteria, notes, workflowTasks } = req.body;
        const updateData = {};
        if (petitionCategory !== undefined)
            updateData.petitionCategory = petitionCategory;
        if (fieldCategory !== undefined)
            updateData.fieldCategory = fieldCategory;
        if (currentStage !== undefined)
            updateData.currentStage = Number(currentStage);
        if (assignedWriter !== undefined)
            updateData.assignedWriter = assignedWriter;
        if (assignedReviewer !== undefined)
            updateData.assignedReviewer = assignedReviewer;
        if (riskLevel !== undefined)
            updateData.riskLevel = riskLevel;
        if (targetFilingDate !== undefined)
            updateData.targetFilingDate = targetFilingDate;
        if (uscisServiceCenter !== undefined)
            updateData.uscisServiceCenter = uscisServiceCenter;
        if (premiumProcessing !== undefined)
            updateData.premiumProcessing = Boolean(premiumProcessing);
        if (dhanasarProngs !== undefined)
            updateData.dhanasarProngs = dhanasarProngs;
        if (eb1aCriteria !== undefined)
            updateData.eb1aCriteria = eb1aCriteria;
        if (req.body.status !== undefined)
            updateData.status = req.body.status;
        if (req.body.priority !== undefined)
            updateData.priority = req.body.priority;
        if (workflowTasks !== undefined && Array.isArray(workflowTasks)) {
            let existingNotesObj = {};
            if (existing.notes) {
                try {
                    existingNotesObj = JSON.parse(existing.notes);
                }
                catch {
                    existingNotesObj = { rawNotes: existing.notes };
                }
            }
            updateData.notes = JSON.stringify({
                ...existingNotesObj,
                workflowTasks,
                lastUpdated: new Date().toISOString()
            });
        }
        else if (notes !== undefined) {
            updateData.notes = notes;
        }
        const updated = await prisma.case.update({
            where: { id: existing.id },
            data: updateData,
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            }
        });
        return res.json({ success: true, data: formatCaseResponse(updated) });
    }
    catch (error) {
        console.error('Error in updateCase:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const updateStage = async (req, res) => {
    const { caseNumber } = req.params;
    const parseResult = updateStageSchema.safeParse(req.body);
    if (!parseResult.success) {
        return res.status(400).json({ success: false, error: 'Validation Failed', details: parseResult.error.errors });
    }
    const newStage = parseResult.data.stageId ?? parseResult.data.stage ?? parseResult.data.newStageId ?? parseResult.data.newStage;
    if (newStage === undefined || isNaN(newStage)) {
        return res.status(400).json({ success: false, error: 'stageId is required and must be a number between 1 and 50' });
    }
    try {
        const existing = await prisma.case.findFirst({
            where: {
                OR: [
                    { caseNumber },
                    { id: caseNumber }
                ]
            }
        });
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Case not found' });
        }
        const stageNum = Number(newStage);
        const updateData = {
            currentStage: stageNum
        };
        if (stageNum === 6) {
            updateData.status = 'Completed';
        }
        else if (stageNum === 7) {
            updateData.status = 'Delivered';
        }
        else if (stageNum < 6 && (existing.status === 'Completed' || existing.status === 'Delivered')) {
            updateData.status = 'In Progress';
        }
        const updatedCase = await prisma.case.update({
            where: { id: existing.id },
            data: updateData,
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            }
        });
        return res.json({ success: true, data: formatCaseResponse(updatedCase) });
    }
    catch (error) {
        console.error('Error in updateStage:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
const intakeCaseSchema = z.object({
    clientName: z.string().min(2).max(100),
    clientEmail: z.string().email(),
    phone: z.string().min(5).optional(),
    countryOfBirth: z.string().min(2).optional(),
    currentField: z.string().min(2),
    highestDegree: z.enum(["Ph.D.", "Master's", "Bachelor's + 5 yrs", "Exceptional Ability"]).optional(),
    university: z.string().min(2).optional(),
    petitionCategory: z.enum(['EB-2 NIW', 'EB-1A', 'O-1', 'Resume Building', 'Profile Building', 'Immigration Editorial Services', 'Mexico TR Visa']),
    fieldCategory: z.string().min(2),
    assignedWriter: z.string().optional(),
    assignedReviewer: z.string().optional(),
    riskLevel: z.enum(['low', 'medium', 'high']).optional(),
    targetFilingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    uscisServiceCenter: z.enum(['Nebraska (NSC)', 'Texas (TSC)']),
    premiumProcessing: z.boolean()
});
export const intakeCase = async (req, res) => {
    const result = intakeCaseSchema.safeParse(req.body);
    if (!result.success) {
        return res.status(400).json({ success: false, error: 'Validation Failed: ' + result.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', '), details: result.error.errors });
    }
    const data = result.data;
    try {
        const transactionResult = await prisma.$transaction(async (tx) => {
            let client = await tx.client.findUnique({ where: { email: data.clientEmail } });
            if (client) {
                const existingCase = await tx.case.findFirst({
                    where: {
                        clientId: client.id,
                        petitionCategory: data.petitionCategory
                    }
                });
                if (existingCase) {
                    throw new Error('DUPLICATE_CASE');
                }
            }
            else {
                const creatorEmail = req.user?.email || 'unknown';
                client = await tx.client.create({
                    data: {
                        name: data.clientName,
                        email: data.clientEmail,
                        phone: data.phone || '+1 (555) 012-3456',
                        countryOfBirth: data.countryOfBirth || 'United States',
                        currentField: data.currentField,
                        highestDegree: data.highestDegree || 'Ph.D.',
                        university: data.university || 'Standard University',
                        status: 'Active'
                    }
                });
            }
            const caseNumber = await generateUniqueCaseNumber(tx, data.petitionCategory);
            const creatorEmail = req.user?.email || 'unknown';
            const newCase = await tx.case.create({
                data: {
                    caseNumber,
                    clientId: client.id,
                    petitionCategory: data.petitionCategory,
                    fieldCategory: data.fieldCategory,
                    assignedWriter: data.assignedWriter || 'Petition Drafter 1',
                    assignedReviewer: data.assignedReviewer || 'Senior Reviewer',
                    riskLevel: data.riskLevel || 'low',
                    targetFilingDate: data.targetFilingDate || '2026-12-31',
                    uscisServiceCenter: data.uscisServiceCenter,
                    premiumProcessing: data.premiumProcessing,
                    currentStage: 1,
                    notes: `[Created By: ${creatorEmail}]`
                },
                include: {
                    client: true,
                    documents: true,
                    recommenders: true
                }
            });
            return { client, caseItem: newCase };
        });
        return res.status(201).json({
            success: true,
            message: 'Intake process completed and saved to database.',
            data: transactionResult.caseItem
        });
    }
    catch (error) {
        if (error.message === 'DUPLICATE_CASE') {
            return res.status(409).json({
                success: false,
                error: 'Duplicate record: Candidate already has a case registered with this petition category.'
            });
        }
        return res.status(500).json({
            success: false,
            error: error.message || 'Database error: Failed to process intake.'
        });
    }
};
export const deleteCase = async (req, res) => {
    const { id } = req.params;
    if (!id) {
        return res.status(400).json({ success: false, error: 'Case ID is required' });
    }
    try {
        const existingCase = await prisma.case.findFirst({
            where: {
                OR: [
                    { id },
                    { caseNumber: id }
                ]
            }
        });
        if (!existingCase) {
            return res.status(404).json({ success: false, error: 'Case record not found' });
        }
        const targetId = existingCase.id;
        await prisma.$transaction(async (tx) => {
            // Delete associated tasks, recommenders, documents, messages, payments
            await tx.task.deleteMany({ where: { caseId: targetId } });
            await tx.recommender.deleteMany({ where: { caseId: targetId } });
            await tx.document.deleteMany({ where: { caseId: targetId } });
            await tx.message.deleteMany({ where: { caseId: targetId } });
            await tx.payment.deleteMany({ where: { caseId: targetId } });
            // Delete case record
            await tx.case.delete({ where: { id: targetId } });
        });
        console.log(`[CASE DEBUG] Case deleted successfully: ${targetId} (${existingCase.caseNumber})`);
        return res.json({ success: true, message: `Case ${existingCase.caseNumber} deleted successfully.` });
    }
    catch (error) {
        console.error(`[CASE DEBUG] Error deleting case ${id}:`, error.message);
        return res.status(500).json({ success: false, error: error.message || 'Failed to delete case' });
    }
};
export const createRecommender = async (req, res) => {
    const { caseId } = req.params;
    const userRole = req.user?.role?.toLowerCase();
    const userEmail = req.user?.email;
    try {
        if (!caseId) {
            return res.status(400).json({ success: false, error: 'Case identifier is required' });
        }
        // 1. Resolve case by either UUID id or caseNumber
        const caseItem = await prisma.case.findFirst({
            where: {
                OR: [
                    { id: caseId },
                    { caseNumber: caseId }
                ]
            },
            include: {
                client: true
            }
        });
        if (!caseItem) {
            return res.status(404).json({ success: false, error: `Case not found for identifier: ${caseId}` });
        }
        // 2. Client ownership authorization enforcement
        if (userRole === 'client') {
            if (!userEmail) {
                return res.status(401).json({ success: false, error: 'Unauthorized: Missing user email in session' });
            }
            const client = await prisma.client.findUnique({
                where: { email: userEmail }
            });
            if (!client || caseItem.clientId !== client.id) {
                console.warn(`[AUTH FORBIDDEN] Client ${userEmail} attempted unauthorized recommender submission for case ${caseItem.caseNumber} (owner clientId: ${caseItem.clientId})`);
                return res.status(403).json({
                    success: false,
                    error: 'Forbidden: You are not authorized to submit recommenders for this case'
                });
            }
        }
        // 3. Normalize input: support single recommender or bulk array
        let candidates = [];
        if (Array.isArray(req.body)) {
            candidates = req.body;
        }
        else if (req.body?.recommenders && Array.isArray(req.body.recommenders)) {
            candidates = req.body.recommenders;
        }
        else if (req.body?.name) {
            candidates = [req.body];
        }
        else {
            return res.status(400).json({
                success: false,
                error: 'Invalid request body: Expected recommender details or recommenders array'
            });
        }
        if (candidates.length === 0) {
            return res.status(400).json({ success: false, error: 'No recommender entries provided' });
        }
        // 4. Fetch existing recommenders for this case to prevent duplicate submissions
        const existingRecs = await prisma.recommender.findMany({
            where: { caseId: caseItem.id }
        });
        const results = [];
        const errors = [];
        for (const item of candidates) {
            const rawName = (item.name || '').trim();
            if (!rawName) {
                errors.push({ item, error: 'Recommender name is required' });
                continue;
            }
            const title = item.title || item.field || 'Independent Expert';
            const organization = item.organization || item.institution || 'US Research Institute';
            const relationship = item.relationship || 'Independent Expert';
            const status = item.status || 'Identified';
            const cvReceived = item.cvReceived !== undefined ? Boolean(item.cvReceived) : true;
            const keyContributionsMentioned = item.keyContributionsMentioned || [
                'Attests to candidate original algorithmic contributions',
                'Validates national merit'
            ];
            // Check for existing recommender by name (case-insensitive)
            const existing = existingRecs.find(r => r.name.trim().toLowerCase() === rawName.toLowerCase());
            try {
                if (existing) {
                    // Update existing recommender record rather than creating a duplicate
                    const updated = await prisma.recommender.update({
                        where: { id: existing.id },
                        data: {
                            title,
                            organization,
                            relationship,
                            status: existing.status === 'Identified' ? status : existing.status,
                            cvReceived: existing.cvReceived || cvReceived,
                            keyContributionsMentioned
                        }
                    });
                    results.push(updated);
                }
                else {
                    // Create new recommender record using the actual caseItem.id (UUID)
                    const created = await prisma.recommender.create({
                        data: {
                            caseId: caseItem.id, // Always use UUID from caseItem
                            name: rawName,
                            title,
                            organization,
                            relationship,
                            status,
                            cvReceived,
                            keyContributionsMentioned
                        }
                    });
                    results.push(created);
                }
            }
            catch (err) {
                console.error(`[RECOMMENDER ERROR] Failed to save recommender ${rawName}:`, err);
                errors.push({ name: rawName, error: err.message || 'Database write error' });
            }
        }
        if (results.length === 0 && errors.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'Failed to process recommenders',
                details: errors
            });
        }
        const statusCode = errors.length > 0 ? 207 : 201;
        return res.status(statusCode).json({
            success: true,
            data: results.length === 1 && !Array.isArray(req.body?.recommenders) && !Array.isArray(req.body) ? results[0] : results,
            totalProcessed: results.length,
            errors: errors.length > 0 ? errors : undefined
        });
    }
    catch (error) {
        console.error('[RECOMMENDER DEBUG] Uncaught error in createRecommender:', error);
        return res.status(500).json({ success: false, error: error.message || 'Internal server error' });
    }
};
export const getRecommendersByCase = async (req, res) => {
    const { caseId } = req.params;
    const userRole = req.user?.role?.toLowerCase();
    const userEmail = req.user?.email;
    try {
        if (!caseId) {
            return res.status(400).json({ success: false, error: 'Case identifier is required' });
        }
        const caseItem = await prisma.case.findFirst({
            where: {
                OR: [
                    { id: caseId },
                    { caseNumber: caseId }
                ]
            },
            include: { client: true }
        });
        if (!caseItem) {
            return res.status(404).json({ success: false, error: 'Case not found' });
        }
        if (userRole === 'client') {
            if (!userEmail) {
                return res.status(401).json({ success: false, error: 'Unauthorized: Missing user email in session' });
            }
            const client = await prisma.client.findUnique({ where: { email: userEmail } });
            if (!client || caseItem.clientId !== client.id) {
                return res.status(403).json({ success: false, error: 'Forbidden: You do not have access to this case' });
            }
        }
        const recommenders = await prisma.recommender.findMany({
            where: { caseId: caseItem.id }
        });
        return res.json({ success: true, data: recommenders });
    }
    catch (error) {
        console.error('Error in getRecommendersByCase:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
};
export const updateWorkflowTasks = async (req, res) => {
    try {
        const { id } = req.params;
        const { workflowTasks, stageGroups, tasks, currentStage } = req.body;
        const tasksToSave = workflowTasks || stageGroups || tasks;
        if (!tasksToSave || !Array.isArray(tasksToSave)) {
            return res.status(400).json({ success: false, error: 'workflowTasks must be an array of stage groups' });
        }
        const existing = await prisma.case.findFirst({
            where: {
                OR: [{ id }, { caseNumber: id }]
            },
            include: { client: true }
        });
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Case not found' });
        }
        // Role-based authorization:
        // If client: verify that logged-in user owns this case
        if (req.user?.role === 'client') {
            const clientRecord = await prisma.client.findUnique({
                where: { email: req.user.email }
            });
            if (!clientRecord || existing.clientId !== clientRecord.id) {
                return res.status(403).json({ success: false, error: 'Unauthorized: You can only update tasks for your own case' });
            }
        }
        else {
            // Staff roles: superadmin, admin, writer, reviewer are allowed
            const allowedRoles = ['superadmin', 'admin', 'writer', 'reviewer'];
            if (!req.user?.role || !allowedRoles.includes(req.user.role.toLowerCase())) {
                return res.status(403).json({ success: false, error: 'Unauthorized: Insufficient permissions' });
            }
        }
        // Parse existing notes to preserve other metadata if present
        let existingNotesObj = {};
        if (existing.notes) {
            try {
                existingNotesObj = JSON.parse(existing.notes);
            }
            catch {
                existingNotesObj = { rawNotes: existing.notes };
            }
        }
        const updatedNotes = JSON.stringify({
            ...existingNotesObj,
            workflowTasks: tasksToSave,
            lastUpdated: new Date().toISOString()
        });
        const updatePayload = {
            notes: updatedNotes
        };
        if (currentStage !== undefined && !isNaN(Number(currentStage))) {
            updatePayload.currentStage = Number(currentStage);
        }
        const updated = await prisma.case.update({
            where: { id: existing.id },
            data: updatePayload,
            include: {
                client: true,
                documents: true,
                recommenders: true,
                payments: true,
                messages: true
            }
        });
        return res.json({
            success: true,
            data: formatCaseResponse(updated),
            workflowTasks: tasksToSave,
            message: 'Workflow tasks updated successfully'
        });
    }
    catch (error) {
        console.error('Error in updateWorkflowTasks:', error);
        return res.status(500).json({ success: false, error: error.message || 'Failed to update workflow tasks' });
    }
};
