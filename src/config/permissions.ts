export const ROLE_PERMISSIONS: Record<string, string[]> = {
  superadmin: ['create_client', 'view_clients', 'edit_client', 'delete_client', 'case.create', 'case.view', 'case.assign', 'task.manage', 'review.submit', 'review.decide'],
  admin: ['create_client', 'view_clients', 'edit_client', 'delete_client', 'case.create', 'case.view', 'case.assign', 'task.manage', 'review.submit', 'review.decide'],
  writer: ['view_clients', 'case.view', 'task.manage', 'review.submit'],
  reviewer: ['view_clients', 'case.view', 'task.manage', 'review.decide'],
  client: ['case.view', 'view_clients']
};

export const STAFF_ROLES = ['superadmin', 'admin', 'writer', 'reviewer'] as const;
export const ADMIN_ROLES = ['superadmin', 'admin'] as const;

export const isAdminRole = (role?: string): boolean =>
  !!role && (ADMIN_ROLES as readonly string[]).includes(role.toLowerCase());
