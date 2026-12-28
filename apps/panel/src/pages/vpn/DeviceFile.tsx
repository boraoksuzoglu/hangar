// A device's file, shown once: as a QR code for a phone, as a file for a computer.

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { useTranslation } from 'react-i18next';
import { Button, CopyButton, Modal, Notice } from '../../components/ui/index.ts';

export type NewFile = { name: string; conf: string; pending: boolean };

/** WireGuard names the connection after the file, and takes 15 plain characters. */
const fileName = (name: string) =>
  `${
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\u0131/g, 'i')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+/, '')
      .slice(0, 15)
      .replace(/-+$/, '') || 'hangar'
  }.conf`;

export function DeviceFile({ file, onClose }: { file: NewFile | null; onClose: () => void }) {
  const { t } = useTranslation(['vpn', 'common']);
  const [qr, setQr] = useState('');
  useEffect(() => {
    setQr('');
    if (file) void QRCode.toDataURL(file.conf, { margin: 1, width: 560, errorCorrectionLevel: 'L' }).then(setQr);
  }, [file]);
  if (!file) return null;
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([file.conf], { type: 'application/octet-stream' }));
    a.download = fileName(file.name);
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Modal open onClose={onClose} title={t('file.title', { name: file.name })}>
      <div className="space-y-4">
        <Notice tone="warn">{t('file.once')}</Notice>
        {file.pending && <Notice>{t('file.pending')}</Notice>}
        <div className="space-y-2">
          <div className="text-sm font-medium">{t('file.phone')}</div>
          <p className="text-sm text-muted">{t('file.phoneHint')}</p>
          {qr && <img src={qr} alt={t('file.qrAlt')} className="mx-auto h-64 w-64 rounded-inner bg-white p-2" />}
        </div>
        <div className="space-y-2">
          <div className="text-sm font-medium">{t('file.computer')}</div>
          <p className="text-sm text-muted">
            {t('file.computerHint')}{' '}
            <a className="underline" href="https://www.wireguard.com/install/" target="_blank" rel="noreferrer">
              wireguard.com/install
            </a>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={download}>{t('file.download')}</Button>
            <CopyButton value={file.conf} />
          </div>
        </div>
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose}>
            {t('file.done')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
