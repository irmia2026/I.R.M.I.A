import type { ChannelActions } from '../commands/channel-actions.ts';
import type { QqOfficialChannel } from './qq-official.ts';
import type { ShortRefs } from './short-refs.ts';

import { disabledGroupActions, hasGroupAction, runGroupAction } from './qq-group-api.ts';
export const defaultOfficialWrites = [
  'group.mute', 'message.recall', 'group.review', 'group.kick', 'group.blacklistset',
] as const;

/** 只复用网关已持有的公开状态，不序列化含 sessionId 的整份快照。 */
export function officialActions(channel: Pick<QqOfficialChannel,'name'|'selfIds'> & {
  requestGroup?: QqOfficialChannel['requestGroup'];
  snapshot(): {gateway: {connected:boolean; reconnectAttempts:number}};
}, writes: readonly string[] = defaultOfficialWrites, emit: Parameters<typeof runGroupAction>[4] = () => {},
shortRefs: ShortRefs | null = null, account: () => string | undefined = () => channel.selfIds()[0]): ChannelActions {
  return {
    channel: channel.name,
    account,
    ...(channel.requestGroup ? { unavailable: disabledGroupActions(writes) } : {}),
    writes,
    supports: (id,kind) => id === 'channel.status' || id === 'channel.account' ||
      (!!channel.requestGroup && (!kind || kind==='group') && hasGroupAction(id,writes)),
    async execute(id,args,ctx) {
      if (channel.requestGroup && hasGroupAction(id,writes)) {
        return runGroupAction(channel.requestGroup.bind(channel),id,args,ctx,emit,
          shortRefs,channel.name,account());
      }
      if (id === 'channel.account') {
        const ids = channel.selfIds();
        return ids.length
          ? {ok:true,summary:'机器人 OpenID：'+ids.join('、')}
          : {ok:false,errorCode:'unknown-account',summary:'网关尚未确认机器人 OpenID'};
      }
      if (id !== 'channel.status') return {ok:false,errorCode:'unsupported',summary:'官机不支持此操作'};
      const {connected,reconnectAttempts} = channel.snapshot().gateway;
      return {ok:true,summary:connected ? '网关已连接' : '网关未连接，重连次数 '+reconnectAttempts};
    },
  };
}
