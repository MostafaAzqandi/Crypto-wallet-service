import mongoose from 'mongoose';

export const connectDatabase = async (): Promise<void> => {
  const mongoUri = process.env.MONGO_URI;

  if (!mongoUri) {
    console.error('CRITICAL: MONGO_URI is missing from the environment variables.');
    process.exit(1);
  }

  try {
    mongoose.connection.on('connected', () => console.log('MongoDB connected successfully.'));
    mongoose.connection.on('error', (err) => console.error(`MongoDB runtime connection error: ${err}`));
    mongoose.connection.on('disconnected', () => console.warn('MongoDB disconnected.'));

    await mongoose.connect(mongoUri);
  } catch (error) {
    console.error(`CRITICAL: Failed to initialize database connection: ${error}`);
    process.exit(1);
  }
};