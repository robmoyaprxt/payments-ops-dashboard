// The Kafka sink: Confluent's JavaScript client (librdkafka), so network work runs on native threads (D-05).
import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { OutMessage, Sink } from './capture.ts';

// Connects in the background and keeps trying: the connector must work whether or not Kafka is up (R-AUTH-02). Until the
// producer is connected, the sink waits, so the capture buffer fills and then drops new events (R-AUTH-03).
export function createKafkaSink(brokers: string, topic: string): { sink: Sink; close: () => Promise<void> } {
  const kafka = new KafkaJS.Kafka({
    kafkaJS: { brokers: [brokers], clientId: 'ops-capture', logLevel: KafkaJS.logLevel.ERROR },
  });
  // The client's own queue is bounded too (R-AUTH-03): 5,000 messages.
  const producer = kafka.producer({ kafkaJS: { acks: 1 }, 'queue.buffering.max.messages': 5000 });
  let connected: Promise<void> | null = null;
  const connect = (): Promise<void> =>
    (connected ??= (async () => {
      for (;;) {
        try {
          await producer.connect();
          return;
        } catch (e) {
          console.error(`[capture] kafka connect failed, retrying: ${(e as Error).message}`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })());
  void connect();
  const sink: Sink = async (messages: OutMessage[]) => {
    await connect();
    await producer.send({ topic, messages: messages.map((m) => ({ key: m.key ?? null, value: m.value })) });
  };
  return { sink, close: () => producer.disconnect() };
}
