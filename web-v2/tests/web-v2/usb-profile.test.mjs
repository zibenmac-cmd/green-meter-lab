import test from 'node:test';
import assert from 'node:assert/strict';
import {realSocketProfile,FEATURE_VERSION} from '../../lib/learning-v2.mjs';
const profile=t=>FEATURE_VERSION+'|socket128|'+t+'|192.168.1.2|8266|6400|128';
test('USB gateway profiles and historical direct profiles remain distinct and accepted',()=>{
 assert(realSocketProfile(profile('usb')));assert(realSocketProfile(profile('client')));
 assert(!realSocketProfile(profile('ble')));assert(!realSocketProfile(profile('server')));
 for(const host of ['127.0.0.1','localhost','::1'])assert(!realSocketProfile(profile('usb').replace('192.168.1.2',host)));
 assert(!realSocketProfile(null));assert(!realSocketProfile('demo|socket128|usb|192.168.1.2'));
});
