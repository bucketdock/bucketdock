'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { deleteConnection, type Connection } from '@/lib/tauri';
import { useConnectionInTransfer, useTransfersStore } from '@/store/transfers-store';
import { useAppStore } from '@/store/app-store';

interface Props {
  open: boolean;
  onClose: () => void;
  connection: Connection | null;
}

export default function DeleteConnectionConfirm({ open, onClose, connection }: Props) {
  const inUse = useConnectionInTransfer(connection?.id);
  const [deleting, setDeleting] = React.useState(false);

  async function handleDelete() {
    if (!connection || inUse) return;
    setDeleting(true);
    try {
      await deleteConnection(connection.id);
      useAppStore.getState().removeConnectionLocal(connection.id);
      // Keep transfer history from covering the first connection button.
      if (useAppStore.getState().connections.length === 0) {
        useTransfersStore.getState().setOpen(false);
      }
      toast.success(`"${connection.name}" deleted`);
      onClose();
    } catch (err: unknown) {
      toast.error(`Failed to delete: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Delete Connection"
      busy={deleting}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" onClick={handleDelete} disabled={deleting || inUse}>
            {deleting && <Spinner className="w-3.5 h-3.5" />}
            Delete
          </Button>
        </>
      }
    >
      {inUse && <p role="status" className="text-sm text-amber-600">
        Finish or cancel transfers on this connection before deleting it.
      </p>}
      <p className="text-sm text-neutral-600 dark:text-neutral-400 break-words">
        Delete connection{' '}
        <span className="font-semibold text-foreground">&quot;{connection?.name}&quot;</span>?{' '}
        Stored credentials will be removed from your keychain.
      </p>
    </Modal>
  );
}
