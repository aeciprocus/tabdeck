// background/scheduler.js — the extension's alarms, named in one place.
export const reviewAlarmName = 'ankiReviewAlarm';       // passive-mode interval
export const lockdownAlarmName = 'ankiLockdownAlarm';   // break timer between Focus sessions
export const autoResumeAlarmName = 'ankiAutoResumeAlarm';
export const scheduleAlarmName = 'ankiScheduleAlarm';   // 1-min heartbeat enforcing the Focus calendar

export function armScheduleHeartbeat() {
    chrome.alarms.create(scheduleAlarmName, { periodInMinutes: 1 });
}
