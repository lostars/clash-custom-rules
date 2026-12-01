
// ==UserScript==
// @name         Hoppscotch Backup
// @namespace    hoppscotch-backup
// @version      1.0.0
// @description  Export and restore Hoppscotch localStorage as JSON.
// @match        *://hoppscotch.dev.orb.local/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @homepageURL  https://github.com/lostars/clash-custom-rules
// @supportURL   https://github.com/lostars/clash-custom-rules/issues
// @updateURL    https://raw.githubusercontent.com/lostars/clash-custom-rules/main/hoppscotch-backup.user.js
// @downloadURL  https://raw.githubusercontent.com/lostars/clash-custom-rules/main/hoppscotch-backup.user.js
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    const FORMAT = 'hoppscotch-backup';
    const VERSION = 1;
    const DIALOG_ID = 'hoppscotch-backup-import';

    function snapshot() {
        return Object.fromEntries(
            Object.keys(localStorage).map(key => [
                key, localStorage.getItem(key)
            ])
        );
    }

    function replaceStorage(data) {
        localStorage.clear();

        for (const [key, value] of Object.entries(data)) {
            localStorage.setItem(key, value);
        }
    }

    function validate(backup) {
        const data = backup?.data;

        if (
            backup?.format !== FORMAT ||
            backup.version !== VERSION ||
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data) ||
            !Object.values(data).every(
                value => typeof value === 'string'
            )
        ) {
            throw new Error('无效的备份文件');
        }

        return data;
    }

    function exportBackup() {
        try {
            const backup = {
                format: FORMAT,
                version: VERSION,
                origin: location.origin,
                createdAt: new Date().toISOString(),
                data: snapshot()
            };

            const url = URL.createObjectURL(new Blob(
                [JSON.stringify(backup, null, 2)],
                { type: 'application/json' }
            ));

            const a = document.createElement('a');

            a.href = url;
            a.download = `hoppscotch-${backup.createdAt.replace(/[:.]/g, '-')}.json`;

            document.body.appendChild(a);
            a.click();
            a.remove();

            setTimeout(() => URL.revokeObjectURL(url), 1000);

        } catch (error) {
            alert(`导出失败：${error.message}`);
        }
    }

    function importBackup() {
        if (document.getElementById(DIALOG_ID)) return;

        const dialog = document.createElement('dialog');

        dialog.id = DIALOG_ID;
        dialog.style.cssText = `
            position: fixed;
            inset: 0;
            margin: auto;
            padding: 24px;
            width: min(400px, 90vw);
            height: fit-content;
            border: 1px solid GrayText;
            border-radius: 12px;
            background: Canvas;
            color: CanvasText;
            color-scheme: light dark;
            font: 14px/1.6 system-ui, sans-serif;
        `;

        dialog.innerHTML = `
            <form style="display:grid;gap:14px">
                <strong style="font-size:17px">
                    导入 Hoppscotch 备份
                </strong>

                <input
                    type="file"
                    accept=".json,application/json"
                    required
                    style="width:100%;color:inherit"
                >

                <p style="margin:0">
                    导入将覆盖当前站点的本地数据。
                    请先关闭其他 Hoppscotch 标签页。
                </p>

                <p
                    role="alert"
                    style="margin:0;color:#e05252"
                    hidden
                ></p>

                <div style="display:flex;justify-content:flex-end;gap:12px">
                    <button type="button">取消</button>
                    <button type="submit">导入</button>
                </div>
            </form>
        `;

        const form = dialog.querySelector('form');
        const input = form.querySelector('input');
        const cancel = form.querySelector('button[type="button"]');
        const submit = form.querySelector('button[type="submit"]');
        const message = form.querySelector('[role="alert"]');

        for (const button of [cancel, submit]) {
            button.style.cssText = `
                padding: 6px 16px;
                border: 1px solid GrayText;
                border-radius: 6px;
                background: ButtonFace;
                color: ButtonText;
                cursor: pointer;
            `;
        }

        cancel.addEventListener('click', () => dialog.close());

        dialog.addEventListener(
            'close',
            () => dialog.remove(),
            { once: true }
        );

        dialog.addEventListener('cancel', event => {
            if (submit.disabled) event.preventDefault();
        });

        form.addEventListener('submit', async event => {
            event.preventDefault();

            const file = input.files[0];

            if (!file || submit.disabled) return;

            submit.disabled = cancel.disabled = input.disabled = true;
            message.hidden = true;

            try {
                const data = validate(JSON.parse(await file.text()));
                const original = snapshot();

                try {
                    replaceStorage(data);
                } catch (error) {
                    try {
                        replaceStorage(original);
                    } catch (rollbackError) {
                        throw new Error(
                            `写入失败且回滚失败：${rollbackError.message}`
                        );
                    }

                    throw error;
                }

                dialog.close();
                location.reload();

            } catch (error) {
                message.textContent = `导入失败：${error.message}`;
                message.hidden = false;
                submit.disabled = cancel.disabled = input.disabled = false;
            }
        });

        document.body.appendChild(dialog);
        dialog.showModal();
    }

    GM_registerMenuCommand('导出 JSON', exportBackup);
    GM_registerMenuCommand('导入 JSON', importBackup);
})();

