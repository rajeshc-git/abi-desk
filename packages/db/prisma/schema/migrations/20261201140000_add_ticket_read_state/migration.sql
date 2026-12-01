-- CreateTable: per-user ticket read cursor for enterprise cross-device unread badges
CREATE TABLE "ticket_read_state" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "ticketId" UUID NOT NULL,
    "lastReadAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_read_state_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ticket_read_state_tenantId_userId_idx" ON "ticket_read_state"("tenantId", "userId");

-- CreateIndex
CREATE INDEX "ticket_read_state_ticketId_idx" ON "ticket_read_state"("ticketId");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_read_state_userId_ticketId_key" ON "ticket_read_state"("userId", "ticketId");

-- AddForeignKey
ALTER TABLE "ticket_read_state" ADD CONSTRAINT "ticket_read_state_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_read_state" ADD CONSTRAINT "ticket_read_state_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_read_state" ADD CONSTRAINT "ticket_read_state_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable Row Level Security matching tenant_isolation convention
ALTER TABLE public.ticket_read_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.ticket_read_state;
CREATE POLICY tenant_isolation ON public.ticket_read_state
  USING (app.rls_bypassed() OR "tenantId" = app.current_tenant_id())
  WITH CHECK (app.rls_bypassed() OR "tenantId" = app.current_tenant_id());
