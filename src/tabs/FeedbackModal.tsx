// src/tabs/FeedbackModal.tsx - Tells how to report a problem or send an idea

import { ModalRoot } from "@decky/ui";
import { call } from "@decky/api";
import { ReactNode, VFC, useEffect, useState } from "react";
import { BsCheckLg, BsHeartFill } from "react-icons/bs";
import { QRCodeSVG } from "qrcode.react";
import { SettingsLook } from "./Rows";
import { t } from "../i18n";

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
                <div className="dt-feedback-title">{t('feedback.title')}</div>
                <div className="dt-feedback-columns">
                    <div className="dt-todo">
                        {debugMode
                            ? <Step mark={<BsCheckLg size={11} />} tone="good">{t('feedback.debugOn')}</Step>
                            : <Step mark={1} tone="warn">{t('feedback.debugOff')}</Step>}
                        <Step mark={2}>{t('feedback.step2')}</Step>
                        <Step mark={3}>{t('feedback.step3')}</Step>
                        <Step mark={4}>
                            {t('feedback.step4')}
                            <div className="dt-path">{info?.log_file.split('/').slice(1).map((name, i) => <span key={i}>/{name}</span>)}</div>
                        </Step>
                    </div>
                    <div className="dt-issue">
                        <QRCodeSVG value={info ? `${ISSUE_URL}?body=${encodeURIComponent(`Decky Translator ${info.version}`)}` : ISSUE_URL} size={100} includeMargin />
                        {t('feedback.openIssue')}
                    </div>
                </div>
                <div className="dt-idea">
                    <b>{t('feedback.ideaTitle')}</b>
                    <div>{t('feedback.ideaDesc')}</div>
                </div>
                <div className="dt-thanks"><BsHeartFill size={13} />{t('feedback.thanks')}</div>
            </SettingsLook>
        </ModalRoot>
    );
};
