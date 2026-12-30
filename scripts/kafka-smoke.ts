// Task 1 check: one message goes through the Confluent client to the broker and back.
import { KafkaJS } from '@confluentinc/kafka-javascript';

const brokers = process.env.KAFKA_BROKERS ?? 'kafka:9092';
const topic = 'ops-smoke';
const kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: [brokers] } });
const value = `smoke-${Date.now()}`;

const producer = kafka.producer();
await producer.connect();
await producer.send({ topic, messages: [{ key: 'k', value }] });
await producer.disconnect();

const consumer = kafka.consumer({ kafkaJS: { groupId: `smoke-${Date.now()}`, fromBeginning: true } });
await consumer.connect();
await consumer.subscribe({ topic });
const got = await new Promise<string>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no message back within 30 s')), 30000);
  void consumer.run({
    eachMessage: async ({ message }) => {
      if (message.value?.toString() === value) {
        clearTimeout(timer);
        resolve(value);
      }
    },
  });
});
await consumer.disconnect();
console.log(`smoke test passed: ${got} went through ${brokers} and back`);
process.exit(0);
