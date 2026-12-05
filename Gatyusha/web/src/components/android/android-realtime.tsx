"use client";
import * as React from 'react';
import {AndroidVideo} from './android-video';

/** Shared player for the task workspace and standalone device view. */
export function AndroidRealtime({sessionId,revision,interactive,onReady,fallback}:{sessionId:string;revision:string;interactive:boolean;onReady:(ready:boolean)=>void;fallback:React.ReactNode}){
 return <AndroidVideo sessionId={sessionId} revision={revision} canControl={interactive} onReady={onReady} fallback={fallback}/>;
}
