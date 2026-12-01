import type {Entity,Unit,View} from '../core/store.js';
import {member, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {fail, id, text, version} from '../core/input.js';
import type {Instant,Json} from '../core/input.js';

export interface Receiver extends Entity {
  brand: string;
  destination: string;
  channel: 'shop' | 'distribution';
  code: string;
  address: string;
  contact: string;
  startedAt: Instant;
  suspended?: {at: Instant; reason: string; by: string};
}

export function addReceiver(tx: Unit, input: Json): Receiver {
  role(tx.actor, 'brand');
  const destination = id(input, 'destination');
  if (destination === tx.actor.org) {
    fail('receiver_identity', '外部接收方应使用独立机构编号', 422);
  }
  const channel = input.channel;
  if (channel !== 'shop' && channel !== 'distribution') {
    fail('invalid_channel', '请选择门店或配送中心', 422);
  }
  const code = id(input, 'code');
  if (tx.all<Receiver>('receiver').some(item =>
    item.brand === tx.actor.org && (item.code === code || item.destination === destination),
  )) {
    fail('receiver_exists', '该委托方已经登记同编号或同接收机构');
  }
  const receiver = tx.insert<Receiver>('receiver', {
    id: id(input, 'receiver'), revision: 1, brand: tx.actor.org, destination, channel, code,
    address: text(input, 'address', 240), contact: text(input, 'contact', 100), startedAt: tx.at,
  });
  tx.audit({kind: 'distribution.receiver-added', subject: receiver.id, orgs: [receiver.brand, destination],
    detail: {channel, code}});
  return receiver;
}

export function suspendReceiver(tx: Unit, input: Json): Receiver {
  role(tx.actor, 'brand');
  const receiver = tx.require<Receiver>('receiver', id(input, 'receiver'));
  member(tx.actor, receiver.brand);
  tx.assertVersion(receiver, version(input));
  if (receiver.suspended) {
    fail('receiver_inactive', '接收方已暂停新出货');
  }
  const suspended = {at: tx.at, by: tx.actor.id, reason: text(input, 'reason', 300)};
  const next = tx.change('receiver', receiver, {suspended});
  tx.audit({kind: 'distribution.receiver-suspended', subject: receiver.id,
    orgs: [receiver.brand, receiver.destination], detail: suspended});
  return next;
}

export function receiverDirectory(view: View, actor: Actor) {
  role(actor, 'brand', 'warehouse');
  const allowed = actor.role === 'brand' ? 'brand' : 'destination';
  return view.all<Receiver>('receiver').filter(item => item[allowed] === actor.org);
}
