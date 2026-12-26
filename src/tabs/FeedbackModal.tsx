// src/tabs/FeedbackModal.tsx - Tells how to report a problem or send an idea

import { ModalRoot } from "@decky/ui";
import { call } from "@decky/api";
import { ReactNode, VFC, useEffect, useState } from "react";
import { BsCheckLg, BsHeartFill } from "react-icons/bs";
import { QRCodeSVG } from "qrcode.react";
import { SettingsLook } from "./Rows";

const ISSUE_URL = 'https://github.com/cat-in-a-box/Decky-Translator/issues/new';

const CSS = `
    .dt-feedback { padding: 0 12px; font-size: 14px; line-height: 20px; color: #c3c9cf; }
    .dt-feedback-title { padding-bottom: 12px; font-size: 18px; line-height: 24px; font-weight: 700; color: #ffffff; }
    .dt-feedback-columns { display: grid; grid-template-columns: minmax(0, 1fr) 100px; gap: 22px; align-items: center; }
    .dt-todo { display: grid; gap: 8px; }
    .dt-todo > div { display: flex; gap: 9px; }
    .dt-todo i { flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: rgba(255, 255, 255, 0.16); color: #ffffff; font-size: 12px; line-height: 20px; font-style: normal; font-weight: 700; }
    .dt-todo > .dt-warn { color: #ffb02e; }
    .dt-todo > .dt-warn i { background: #ffb02e; color: #221500; }
    .dt-todo > .dt-good { color: #5fc487; }
    .dt-todo > .dt-good i { background: #23894a; }
    .dt-path { min-height: 16px; margin-top: 3px; font-family: monospace; font-size: 11px; line-height: 16px; color: #ffffff; }
    .dt-path > span { display: inline-block; }
    .dt-issue { display: grid; justify-items: center; gap: 6px; font-size: 12px; line-height: 16px; white-space: nowrap; color: #aab0b6; }
    .dt-issue svg { border-radius: 4px; }
    .dt-idea { margin-top: 14px; padding: 9px 12px; border-radius: 8px; background: var(--dt-card); }
    .dt-idea b { color: #ffffff; }
    .dt-idea div { font-size: 12px; line-height: 16px; color: #aab0b6; }
    .dt-thanks { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 16px; padding-top: 13px; border-top: 1px solid rgba(255, 255, 255, 0.09); color: #ffffff; }
    .dt-thanks svg { color: var(--dt-tint); }
`;

interface ReportInfo {
    version: string;
    log_file: string;
}

export const useReportInfo = (): ReportInfo | null => {
    const [info, setInfo] = useState<ReportInfo | null>(null);
    useEffect(() => {
        let alive = true;
        call<[], ReportInfo>('get_report_info').then(res => { if (alive) setInfo(res); }).catch(() => {});
        return () => { alive = false; };
    }, []);
    return info;
};

const Step: VFC<{ mark: ReactNode; tone?: 'warn' | 'good'; children: ReactNode }> = ({ mark, tone, children }) => (
    <div className={tone ? `dt-${tone}` : ''}><i>{mark}</i><div>{children}</div></div>
);

export const FeedbackModal: VFC<{ mode: string; debugMode: boolean; closeModal?: () => void }> = ({ mode, debugMode, closeModal }) => {
    const info = useReportInfo();
    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode} className="dt-feedback">
                <style>{CSS}</style>
                <div className="dt-feedback-title">Send feedback</div>
                <div className="dt-feedback-columns">
                    <div className="dt-todo">
                        {debugMode
                            ? <Step mark={<BsCheckLg size={11} />} tone="good">Debug mode is on</Step>
                            : <Step mark={1} tone="warn">Turn on Debug mode, it is off now</Step>}
                        <Step mark={2}>Repeat the problem</Step>
                        <Step mark={3}>Switch to Desktop Mode</Step>
                        <Step mark={4}>
                            Attach this file to your issue on GitHub
                            <div className="dt-path">{info?.log_file.split('/').slice(1).map((name, i) => <span key={i}>/{name}</span>)}</div>
                        </Step>
                    </div>
                    <div className="dt-issue">
                        <QRCodeSVG value={info ? `${ISSUE_URL}?body=${encodeURIComponent(`Decky Translator ${info.version}`)}` : ISSUE_URL} size={100} includeMargin />
                        Open an issue
                    </div>
                </div>
                <div className="dt-idea">
                    <b>Just an idea?</b>
                    <div>Scan the code and write it, no log or Debug mode needed</div>
                </div>
                <div className="dt-thanks"><BsHeartFill size={13} />Thank you, I really appreciate your feedback!</div>
            </SettingsLook>
        </ModalRoot>
    );
};
